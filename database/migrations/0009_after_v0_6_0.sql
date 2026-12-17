-- Every schema and data change after v0.6.0, as one file.

-- ===== v0.6.1 · life (PFI-156) =====

-- Archive and trash of Projects and channels.
--
-- `archived_at` already exists on both tables. The new columns say who archived (shown on the archived screen) and add the
-- trash: a second, independent mark. A Project or channel is archived, trashed, both or neither; restoring from the trash
-- returns it to the state it had before (archived or live), because `archived_at` is not touched by the trash. Nothing
-- below a Project is changed by either mark: what a channel, a Ticket or a Doc may do is worked out from the state of the
-- Project it belongs to on every read, so putting the Project back leaves a channel or a Ticket that was archived or
-- trashed by itself exactly as it was.
--
-- Members, roles, grants, linked Teams, favorites, later, notification settings, webhooks and the switches of automation
-- rules are not rows of these tables and are never written by an archive or a trash.
ALTER TABLE penfii.projects
    ADD COLUMN archived_by uuid,
    ADD COLUMN trashed_at timestamp with time zone,
    ADD COLUMN trashed_by uuid;

ALTER TABLE penfii.channels
    ADD COLUMN archived_by uuid,
    ADD COLUMN trashed_at timestamp with time zone,
    ADD COLUMN trashed_by uuid;

ALTER TABLE ONLY penfii.projects
    ADD CONSTRAINT projects_archived_by_fkey FOREIGN KEY (archived_by) REFERENCES penfii.users(id),
    ADD CONSTRAINT projects_trashed_by_fkey FOREIGN KEY (trashed_by) REFERENCES penfii.users(id),
    ADD CONSTRAINT projects_trashed_chk CHECK ((trashed_at IS NULL) = (trashed_by IS NULL));

ALTER TABLE ONLY penfii.channels
    ADD CONSTRAINT channels_archived_by_fkey FOREIGN KEY (archived_by) REFERENCES penfii.users(id),
    ADD CONSTRAINT channels_trashed_by_fkey FOREIGN KEY (trashed_by) REFERENCES penfii.users(id),
    ADD CONSTRAINT channels_trashed_chk CHECK ((trashed_at IS NULL) = (trashed_by IS NULL));

-- The Workspace trash lists read these rows only.
CREATE INDEX projects_trash_idx ON penfii.projects USING btree (workspace_id, trashed_at DESC, id)
    WHERE (trashed_at IS NOT NULL);
CREATE INDEX channels_trash_idx ON penfii.channels USING btree (trashed_at DESC, id)
    WHERE (trashed_at IS NOT NULL);

-- The permission gate (migration 0008) also covers the trash of a Project: a trashed Project is readable by nobody who
-- cannot restore it, so a step of an automation rule and the change must not interleave. The archive was covered already,
-- and every update of a channel row takes the gate.
DROP TRIGGER permission_gate ON penfii.projects;
CREATE TRIGGER permission_gate BEFORE UPDATE ON penfii.projects
    FOR EACH ROW WHEN (OLD.archived_at IS DISTINCT FROM NEW.archived_at OR OLD.trashed_at IS DISTINCT FROM NEW.trashed_at)
    EXECUTE FUNCTION penfii.permission_changed();

-- `penfii.in_share_scope` is the one SQL rule for "this person is one of the Project's people" (a channel's members, a
-- Doc shared with a Project, Tickets, search, lists). A trashed Project has no people: nothing inside it is readable by
-- anybody, and the people who may restore it find it through the trash lists, which do not use this function. The Rust
-- side of the same rule is `project_role::project_role_sources`. `has_project_role` is the grants half of the old
-- definition (0001), kept apart for the few places that must see the people of a Project in the trash too (who is told
-- when it is restored).
--
-- `in_share_scope` writes those grants out again instead of calling `has_project_role`: PostgreSQL does not inline either
-- function where they are used (a row filter of a list), and a SQL function that calls another SQL function plans that
-- inner call again on every row. Measured on a copy of a dev instance (881 Projects, 1,497 channels, PostgreSQL 17.8), the
-- calling version made the Space read's filter over the Projects of a Workspace take 119 ms instead of 9 ms, and the Space
-- read as a whole 420 ms instead of 50 ms, with the same answers for all 43,317 Project and channel pairs of its members.
-- So the body is: no Project, or a Project in the trash, has no people; otherwise the grants of `has_project_role` and, for
-- a Team's channel, the Team's membership. `migrations::in_share_scope_calls_no_other_function` keeps it one query.
CREATE FUNCTION penfii.has_project_role(p_project uuid, p_user uuid) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$ SELECT EXISTS (SELECT 1 FROM penfii.project_user_grants g WHERE g.project_id = p_project AND g.user_id = p_user) OR EXISTS (SELECT 1 FROM penfii.project_teams pt JOIN penfii.team_members tm ON tm.team_id = pt.team_id WHERE pt.project_id = p_project AND pt.access_role IS NOT NULL AND tm.user_id = p_user) OR EXISTS (SELECT 1 FROM penfii.project_group_grants pg JOIN penfii.groups gr ON gr.id = pg.group_id AND gr.deleted_at IS NULL LEFT JOIN penfii.group_members gm ON gm.group_id = gr.id LEFT JOIN penfii.team_members tm ON tm.team_id = gr.system_team_id WHERE pg.project_id = p_project AND (gm.user_id = p_user OR tm.user_id = p_user)) $$;

CREATE OR REPLACE FUNCTION penfii.in_share_scope(p_project uuid, p_team uuid, p_user uuid) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$ SELECT p_project IS NOT NULL AND NOT EXISTS (SELECT 1 FROM penfii.projects tp WHERE tp.id = p_project AND tp.trashed_at IS NOT NULL) AND (EXISTS (SELECT 1 FROM penfii.project_user_grants g WHERE g.project_id = p_project AND g.user_id = p_user) OR EXISTS (SELECT 1 FROM penfii.project_teams pt JOIN penfii.team_members tm ON tm.team_id = pt.team_id WHERE pt.project_id = p_project AND pt.access_role IS NOT NULL AND tm.user_id = p_user) OR EXISTS (SELECT 1 FROM penfii.project_group_grants pg JOIN penfii.groups gr ON gr.id = pg.group_id AND gr.deleted_at IS NULL LEFT JOIN penfii.group_members gm ON gm.group_id = gr.id LEFT JOIN penfii.team_members tm ON tm.team_id = gr.system_team_id WHERE pg.project_id = p_project AND (gm.user_id = p_user OR tm.user_id = p_user))) AND (p_team IS NULL OR EXISTS (SELECT 1 FROM penfii.team_members t WHERE t.team_id = p_team AND t.user_id = p_user)) $$;

-- The write guard of an archived or trashed Project.
--
-- An archived Project takes no writes to what is inside it: Tickets and their comments, files, labels and links, Sprints,
-- Milestones, saved views, Labels, the Workflow, Automation rules, the calendar, pins and Mirror placements. (Docs and chat
-- have their own paths: a Doc's rights and a channel's `read-only` state, which read the same Project state.) The check is
-- one function, called by a row trigger on each of those tables, so the web app, the API, MCP, an Automation step and a
-- webhook all pass it, and so does a table or an SQL statement nobody thought of. A test fails when a table with a
-- `project_id` is neither guarded here nor on its reviewed list.
--
-- The check takes a shared advisory lock of the Project and then reads the Project's state; archiving or trashing takes the
-- same lock exclusively before it changes the row. A write that is under way when the Project is archived therefore
-- finishes first, and a write that starts after it sees the new state, whichever commits first.
--
-- SQLSTATE `PA409` is a Project that is archived and `PA410` one in the trash; the server answers them as
-- `409 project_archived` and `409 project_trashed`.
CREATE FUNCTION penfii.project_state_key(p_project uuid) RETURNS bigint
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$ SELECT hashtextextended('penfii.project_state:' || p_project::text, 0) $$;

CREATE FUNCTION penfii.require_project_writable(p_project uuid) RETURNS void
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
    SELECT p.archived_at, p.trashed_at INTO archived, trashed FROM penfii.projects p WHERE p.id = p_project;
    IF trashed IS NOT NULL THEN
        RAISE EXCEPTION 'the Project is in the trash' USING ERRCODE = 'PA410';
    ELSIF archived IS NOT NULL THEN
        RAISE EXCEPTION 'the Project is archived' USING ERRCODE = 'PA409';
    END IF;
END
$$;

-- A table with its own `project_id`.
CREATE FUNCTION penfii.guard_project_rows() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF TG_OP <> 'DELETE' THEN
        PERFORM penfii.require_project_writable(NEW.project_id);
    END IF;
    IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.project_id IS DISTINCT FROM NEW.project_id) THEN
        PERFORM penfii.require_project_writable(OLD.project_id);
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;

-- A row of a Ticket (`ticket_id`): the Project is the Ticket's.
CREATE FUNCTION penfii.guard_ticket_rows() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        PERFORM penfii.require_project_writable((SELECT t.project_id FROM penfii.tickets t WHERE t.id = OLD.ticket_id));
        RETURN OLD;
    END IF;
    PERFORM penfii.require_project_writable((SELECT t.project_id FROM penfii.tickets t WHERE t.id = NEW.ticket_id));
    RETURN NEW;
END
$$;

-- A row of a Sprint (`sprint_id`): the Project is the Sprint's.
CREATE FUNCTION penfii.guard_sprint_rows() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        PERFORM penfii.require_project_writable((SELECT s.project_id FROM penfii.sprints s WHERE s.id = OLD.sprint_id));
        RETURN OLD;
    END IF;
    PERFORM penfii.require_project_writable((SELECT s.project_id FROM penfii.sprints s WHERE s.id = NEW.sprint_id));
    RETURN NEW;
END
$$;

CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.tickets
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.sprints
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.milestones
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.labels
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.ticket_types
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.project_views
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.workflow_statuses
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.workflows
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.workflow_drafts
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.project_calendars
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.automation_rules
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.project_pins
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.project_ticket_order
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.ticket_mirrors
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.sprint_archive_schedules
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.ticket_dependencies
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.dependency_waiver_history
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.workflow_transitions
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();

CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.ticket_comments
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_ticket_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.ticket_attachments
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_ticket_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.ticket_labels
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_ticket_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.ticket_milestones
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_ticket_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.ticket_schedules
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_ticket_rows();

CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.sprint_assignments
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_sprint_rows();

-- ===== v0.6.1 · nav (PFI-149) =====

-- Recent visits (PFI-149): one store for what a person opened, of every kind.
--
-- `doc_views` (the Doc home's "opened" list, PFI-078) becomes `recent_visits`, so a Doc is recorded once, in one place, and the
-- Doc home and the recent-visits page read the same rows. One row per person, kind and target holds only the latest time and
-- a count; it is not a log. Only the person it belongs to reads it. The rows say what was opened, never what it said: no
-- title, no text. A title is read from the target when the list is shown, and only if the person may still read it, so a
-- row for a Ticket that was moved out of reach, trashed or never existed shows nothing and is not deleted by being hidden.
-- `target_id` has no foreign key: it points at four tables. A row whose target is gone is removed by the hourly sweep.
ALTER TABLE penfii.doc_views RENAME TO recent_visits;
ALTER TABLE penfii.recent_visits RENAME COLUMN page_id TO target_id;
ALTER TABLE penfii.recent_visits RENAME COLUMN last_viewed_at TO last_visited_at;
ALTER TABLE penfii.recent_visits RENAME COLUMN view_count TO visit_count;
ALTER TABLE penfii.recent_visits ADD COLUMN kind text DEFAULT 'DOC' NOT NULL;
ALTER TABLE penfii.recent_visits ALTER COLUMN kind DROP DEFAULT;
ALTER TABLE penfii.recent_visits DROP CONSTRAINT doc_views_page_id_fkey;
ALTER TABLE penfii.recent_visits DROP CONSTRAINT doc_views_pkey;
ALTER TABLE penfii.recent_visits ADD CONSTRAINT recent_visits_pkey PRIMARY KEY (user_id, kind, target_id);
ALTER TABLE penfii.recent_visits RENAME CONSTRAINT doc_views_count_check TO recent_visits_count_check;
ALTER TABLE penfii.recent_visits RENAME CONSTRAINT doc_views_user_id_fkey TO recent_visits_user_id_fkey;
ALTER TABLE penfii.recent_visits RENAME CONSTRAINT doc_views_workspace_id_fkey TO recent_visits_workspace_id_fkey;
ALTER TABLE penfii.recent_visits ADD CONSTRAINT recent_visits_kind_check
    CHECK ((kind = ANY (ARRAY['TICKET'::text, 'DOC'::text, 'CONVERSATION'::text, 'PROJECT'::text])));
DROP INDEX penfii.doc_views_user_idx;
CREATE INDEX recent_visits_user_idx ON penfii.recent_visits USING btree (user_id, workspace_id, last_visited_at DESC, target_id);

-- The person's own choice, per Workspace: whether new visits are recorded, and for how long they are kept. No row means the
-- defaults (recording on, 90 days). Stopping keeps what is there; only the retention removes it.
CREATE TABLE penfii.recent_visit_settings (
    user_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    retention_days integer DEFAULT 90 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT recent_visit_settings_pkey PRIMARY KEY (user_id, workspace_id),
    CONSTRAINT recent_visit_settings_retention_check CHECK ((retention_days = ANY (ARRAY[7, 30, 90]))),
    CONSTRAINT recent_visit_settings_user_id_fkey FOREIGN KEY (user_id) REFERENCES penfii.users(id),
    CONSTRAINT recent_visit_settings_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES penfii.workspaces(id)
);

-- ===== v0.6.1 · server (PFI-137) =====

-- A per-user access version. The web client reads it from `GET /v1/me` and the user socket's `user.ready` frame; when the two
-- are equal, nothing that decides what the person may read changed in between, and the client does not read its access-
-- sensitive lists again (it used to, on every first `user.ready`).
--
-- One counter per Workspace. It goes up by one, once per transaction, when the transaction commits having changed a row
-- that decides who may read or write in that Workspace. The version of a person is a digest of the counters of every
-- Workspace they have a membership row in (with the Workspace ids, so that leaving a Workspace changes it too); it is only
-- ever compared for equality, and a version once left is never reached again, because every counter only grows.
--
-- The counter row is locked when the transaction commits (a deferred trigger), after every other lock the transaction took,
-- and in Workspace id order: two writers never wait for one another while holding a row the other one needs. A change that
-- is rolled back, or rolled back to a savepoint, marks nothing: the mark is a transaction-local setting and a row of
-- `access_change_marks`, and both follow the transaction.
CREATE TABLE penfii.workspace_access_versions (
    -- No foreign key: the counter is written at commit, when the Workspace of a transaction that deletes it is gone.
    workspace_id uuid PRIMARY KEY,
    version bigint NOT NULL
);

-- One row for each transaction that marked a Workspace, from its first mark to its commit. Its deferred trigger does the
-- counting and removes the row, so the table is empty between transactions.
CREATE TABLE penfii.access_change_marks (
    tx bigint PRIMARY KEY DEFAULT txid_current()
);

-- Records that this transaction changed who may read or write in `p_workspace`. Every writer of the rows of the gate
-- (migration 0008) does it through the triggers below; a service that changes access in another way (a column the triggers
-- do not watch) calls `platform::access_changed`.
CREATE FUNCTION penfii.mark_access_changed(p_workspace uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
    marked text := coalesce(current_setting('penfii.access_marked', true), '');
BEGIN
    IF p_workspace IS NULL OR position(p_workspace::text || ',' IN marked) > 0 THEN
        RETURN;
    END IF;
    IF marked = '' THEN
        INSERT INTO penfii.access_change_marks DEFAULT VALUES;
    END IF;
    PERFORM set_config('penfii.access_marked', marked || p_workspace::text || ',', true);
END
$$;

CREATE FUNCTION penfii.bump_access_versions() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    w uuid;
BEGIN
    FOR w IN
        SELECT DISTINCT part::uuid
          FROM unnest(string_to_array(coalesce(current_setting('penfii.access_marked', true), ''), ',')) AS part
         WHERE part <> ''
         ORDER BY 1
    LOOP
        INSERT INTO penfii.workspace_access_versions (workspace_id, version) VALUES (w, 1)
            ON CONFLICT (workspace_id) DO UPDATE SET version = penfii.workspace_access_versions.version + 1;
    END LOOP;
    PERFORM set_config('penfii.access_marked', '', true);
    DELETE FROM penfii.access_change_marks WHERE tx = NEW.tx;
    RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER bump_access_versions AFTER INSERT ON penfii.access_change_marks
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION penfii.bump_access_versions();

-- The version of one person: a digest of (Workspace, counter) over every Workspace they have a membership row in, whatever
-- its state. A Workspace that never had a change has no counter row and counts as 0.
CREATE FUNCTION penfii.user_access_version(p_user uuid) RETURNS text
    LANGUAGE sql STABLE
    AS $$
    SELECT md5(coalesce(string_agg(m.workspace_id::text || ':' || coalesce(v.version, 0)::text, ',' ORDER BY m.workspace_id), ''))
      FROM penfii.workspace_members m
      LEFT JOIN penfii.workspace_access_versions v ON v.workspace_id = m.workspace_id
     WHERE m.user_id = p_user
$$;

-- The `permission_gate` triggers that the sections above of this file replaced or added (a Project's `trashed_at`, in the life
-- section) call the same `penfii.permission_changed()`, and a channel's trigger fires on every update, so the archive, the trash and the
-- restore of a Project or a channel mark the Workspace through the functions below without a call of their own.
--
-- The row triggers of migration 0008 (`permission_gate`) sit on exactly the tables and changes that decide who may read or
-- write, so they are the places that mark. The functions are replaced with the same body plus the mark.
CREATE OR REPLACE FUNCTION penfii.permission_changed() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    r record;
    ws uuid;
    descriptive text[];
BEGIN
    IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
    -- A row that is deleted together with its parent (a cascade) finds no parent: that delete is the parent's own.
    -- One branch per table: a record's fields are resolved when a statement is planned, so a single CASE over all of them
    -- would not plan.
    IF TG_TABLE_NAME IN ('workspace_members', 'groups', 'tickets', 'teams', 'projects') THEN
        ws := r.workspace_id;
    ELSIF TG_TABLE_NAME = 'channel_members' THEN
        SELECT c.workspace_id INTO ws FROM penfii.conversations c WHERE c.id = r.channel_id;
    ELSIF TG_TABLE_NAME = 'dm_members' THEN
        SELECT c.workspace_id INTO ws FROM penfii.conversations c WHERE c.id = r.conversation_id;
    ELSIF TG_TABLE_NAME = 'channels' THEN
        SELECT c.workspace_id INTO ws FROM penfii.conversations c WHERE c.id = r.id;
    ELSIF TG_TABLE_NAME IN ('project_user_grants', 'project_group_grants', 'project_teams') THEN
        SELECT p.workspace_id INTO ws FROM penfii.projects p WHERE p.id = r.project_id;
    ELSIF TG_TABLE_NAME = 'team_members' THEN
        SELECT t.workspace_id INTO ws FROM penfii.teams t WHERE t.id = r.team_id;
    ELSIF TG_TABLE_NAME = 'group_members' THEN
        SELECT g.workspace_id INTO ws FROM penfii.groups g WHERE g.id = r.group_id;
    END IF;
    IF ws IS NOT NULL THEN
        -- The gate itself is as it was in 0008: every change of a watched row takes the shared lock.
        PERFORM pg_advisory_xact_lock_shared(penfii.permission_gate_key(ws));
        -- A channel row also holds its name, description and topic, and a group row its name: they decide nobody's access.
        -- An update that changes nothing else leaves the version (and the one counter row of the Workspace) alone.
        -- Everything else marks: for a channel the visibility, the Project and Team, the archive and trash marks and the
        -- switch for members' invitations; for a group its deletion and the Team that holds its members; and also a column
        -- added later, until it is named here as descriptive. The rows are compared as documents so that the columns need
        -- not exist when this is written. An INSERT and a DELETE always mark, and so does every other table.
        IF TG_OP = 'UPDATE' THEN
            descriptive := CASE TG_TABLE_NAME
                WHEN 'channels' THEN ARRAY['name', 'description', 'topic']
                WHEN 'groups' THEN ARRAY['name']
            END;
            IF descriptive IS NOT NULL AND (to_jsonb(NEW) - descriptive) = (to_jsonb(OLD) - descriptive) THEN
                RETURN r;
            END IF;
        END IF;
        PERFORM penfii.mark_access_changed(ws);
    END IF;
    RETURN r;
END
$$;

CREATE OR REPLACE FUNCTION penfii.account_permission_changed() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    w uuid;
BEGIN
    FOR w IN SELECT DISTINCT workspace_id FROM penfii.workspace_members WHERE user_id = NEW.id ORDER BY 1 LOOP
        PERFORM pg_advisory_xact_lock_shared(penfii.permission_gate_key(w));
        PERFORM penfii.mark_access_changed(w);
    END LOOP;
    RETURN NEW;
END
$$;

-- Docs have an access list of their own (participants, visibility, the Project or Team a page is scoped to), outside the
-- gate: it decides which pages a person's tree, home and search show.
CREATE FUNCTION penfii.doc_access_changed() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    ws uuid;
BEGIN
    IF TG_TABLE_NAME = 'doc_pages' THEN
        ws := CASE WHEN TG_OP = 'DELETE' THEN OLD.workspace_id ELSE NEW.workspace_id END;
    ELSE
        SELECT p.workspace_id INTO ws FROM penfii.doc_pages p
         WHERE p.id = CASE WHEN TG_OP = 'DELETE' THEN OLD.page_id ELSE NEW.page_id END;
    END IF;
    PERFORM penfii.mark_access_changed(ws);
    RETURN NULL;
END
$$;

CREATE TRIGGER access_version AFTER INSERT OR UPDATE OR DELETE ON penfii.doc_page_participants
    FOR EACH ROW EXECUTE FUNCTION penfii.doc_access_changed();
-- A page's text is saved all the time; only the fields that decide who sees it count.
CREATE TRIGGER access_version AFTER UPDATE ON penfii.doc_pages
    FOR EACH ROW
    WHEN (OLD.visibility IS DISTINCT FROM NEW.visibility
       OR OLD.project_id IS DISTINCT FROM NEW.project_id
       OR OLD.scope_project_id IS DISTINCT FROM NEW.scope_project_id
       OR OLD.scope_team_id IS DISTINCT FROM NEW.scope_team_id
       OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
    EXECUTE FUNCTION penfii.doc_access_changed();

-- ===== v0.6.1 · work (PFI-150, PFI-169) =====

-- Ticket templates (PFI-150).

-- A template is a set of defaults a person may start a new Ticket from: a title, a Markdown description, a type, a
-- priority, an assignee, labels and an estimate. It belongs to one Project and is shared with everyone who can create
-- Tickets there; only a Project admin changes it. Every value is optional, and a blank one fills nothing. A template and
-- the Tickets made with it are not linked: changing or deleting it never touches a Ticket.
-- `name_key` is the name trimmed and lower-cased, so two names that differ only in case are the same name. A deleted
-- template keeps its row (`deleted_at`) and frees its name and its default mark. `label_ids` are not foreign keys: a label
-- or a type that is retired later is simply not applied (and the reader is told), the template itself stays valid.
CREATE TABLE penfii.ticket_templates (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    name text NOT NULL,
    name_key text NOT NULL,
    summary text DEFAULT ''::text NOT NULL,
    title text DEFAULT ''::text NOT NULL,
    description_md text DEFAULT ''::text NOT NULL,
    type_id uuid,
    priority text,
    assignee_id uuid,
    label_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    estimate_value text,
    is_default boolean DEFAULT false NOT NULL,
    version bigint DEFAULT 1 NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT ticket_templates_pkey PRIMARY KEY (id),
    CONSTRAINT ticket_templates_project_fkey FOREIGN KEY (project_id) REFERENCES penfii.projects(id),
    CONSTRAINT ticket_templates_type_fkey FOREIGN KEY (type_id) REFERENCES penfii.ticket_types(id),
    CONSTRAINT ticket_templates_assignee_fkey FOREIGN KEY (assignee_id) REFERENCES penfii.users(id),
    CONSTRAINT ticket_templates_creator_fkey FOREIGN KEY (created_by) REFERENCES penfii.users(id),
    CONSTRAINT ticket_templates_priority_check CHECK ((priority IS NULL OR priority = ANY (ARRAY['LOW'::text, 'MEDIUM'::text, 'HIGH'::text, 'URGENT'::text]))),
    CONSTRAINT ticket_templates_name_check CHECK ((char_length(name) BETWEEN 1 AND 80)),
    CONSTRAINT ticket_templates_summary_check CHECK ((char_length(summary) <= 200))
);

CREATE UNIQUE INDEX ticket_templates_name_idx ON penfii.ticket_templates (project_id, name_key) WHERE (deleted_at IS NULL);

CREATE UNIQUE INDEX ticket_templates_default_idx ON penfii.ticket_templates (project_id) WHERE (is_default AND deleted_at IS NULL);

CREATE INDEX ticket_templates_project_idx ON penfii.ticket_templates (project_id, created_at, id) WHERE (deleted_at IS NULL);

-- Label groups (PFI-169).

-- A Project may sort its labels into groups ("Area", "Customer"). A group has a name, a place in the order of the
-- Project's groups and a way of choosing: `MULTIPLE` (the default: any number of its labels on a Ticket) or `SINGLE` (a
-- live Ticket carries at most one). A label is in at most one group or in none; the labels, their ids and their Ticket
-- relations are not touched by any of this. Deleting a group only takes its labels out of it. `name_key` is the name
-- trimmed and lower-cased: two groups of a Project never share one.
CREATE TABLE penfii.label_groups (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    name text NOT NULL,
    name_key text NOT NULL,
    selection text DEFAULT 'MULTIPLE'::text NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    version bigint DEFAULT 1 NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT label_groups_pkey PRIMARY KEY (id),
    CONSTRAINT label_groups_project_fkey FOREIGN KEY (project_id) REFERENCES penfii.projects(id),
    CONSTRAINT label_groups_creator_fkey FOREIGN KEY (created_by) REFERENCES penfii.users(id),
    CONSTRAINT label_groups_selection_check CHECK ((selection = ANY (ARRAY['MULTIPLE'::text, 'SINGLE'::text]))),
    CONSTRAINT label_groups_name_check CHECK ((char_length(name) BETWEEN 1 AND 50))
);

CREATE UNIQUE INDEX label_groups_name_idx ON penfii.label_groups (project_id, name_key);

CREATE INDEX label_groups_project_idx ON penfii.label_groups (project_id, "position", id);

ALTER TABLE penfii.labels ADD COLUMN group_id uuid;

ALTER TABLE penfii.labels
    ADD CONSTRAINT labels_group_fkey FOREIGN KEY (group_id) REFERENCES penfii.label_groups(id) ON DELETE SET NULL;

CREATE INDEX labels_group_idx ON penfii.labels (group_id) WHERE (group_id IS NOT NULL);

-- Templates and label groups belong to a Project like its labels: an archived Project's are read-only, for the
-- database as well as for the application (the lifecycle guard of the life section above).
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.ticket_templates
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
CREATE TRIGGER project_write_guard BEFORE INSERT OR UPDATE OR DELETE ON penfii.label_groups
    FOR EACH ROW EXECUTE FUNCTION penfii.guard_project_rows();
