-- Every schema and data change after v0.5.4, as one file.

-- ===== maintenance (6th round) =====

-- Mirror placements (6th round, maint).

-- A Mirror is not a Ticket. It is one placement of a Ticket on the Board of another Project of the same Workspace: the
-- Ticket stays single (its text, status, people, comments, files and numbers are the source's), and this row only says in
-- which column of the other Project's workflow, and where in it, the card is shown. Counts, completion, estimates, plans,
-- statistics, search and lists read `tickets` and never see these rows; only the Board and the Ticket detail do.
-- Placements are not work, so they are removed with their Ticket (purge) and never block deleting a column: a column that
-- goes away moves its placements to the initial state of the Project.
CREATE TABLE penfii.ticket_mirrors (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    ticket_id uuid NOT NULL,
    project_id uuid NOT NULL,
    status_id uuid NOT NULL,
    sort_key numeric NOT NULL,
    version bigint DEFAULT 1 NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ticket_mirrors_pkey PRIMARY KEY (id),
    CONSTRAINT ticket_mirrors_ticket_project_key UNIQUE (ticket_id, project_id),
    CONSTRAINT ticket_mirrors_ticket_id_fkey FOREIGN KEY (ticket_id) REFERENCES penfii.tickets(id),
    CONSTRAINT ticket_mirrors_created_by_fkey FOREIGN KEY (created_by) REFERENCES penfii.users(id),
    CONSTRAINT ticket_mirrors_project_workspace_fkey FOREIGN KEY (project_id, workspace_id) REFERENCES penfii.projects(id, workspace_id),
    CONSTRAINT ticket_mirrors_status_fkey FOREIGN KEY (project_id, status_id) REFERENCES penfii.workflow_statuses(project_id, id)
);

CREATE INDEX ticket_mirrors_board_idx ON penfii.ticket_mirrors (project_id, status_id, sort_key, ticket_id);

-- ===== tickets: requester, display settings, copies =====

-- Ticket stakeholders, workspace ticket-field display settings and Ticket copies (6th round, tickets).

-- ===== requester =====

-- The person who asked for the work. Every Ticket has one: the creator, until someone with edit
-- rights changes it. It is information only: it grants no access and is told nothing it could not read.
-- A Ticket written without one (an INSERT that names no requester) gets its creator.
ALTER TABLE penfii.tickets ADD COLUMN requester_id uuid;

UPDATE penfii.tickets SET requester_id = created_by WHERE requester_id IS NULL;

ALTER TABLE penfii.tickets ALTER COLUMN requester_id SET NOT NULL;

ALTER TABLE ONLY penfii.tickets
    ADD CONSTRAINT tickets_requester_id_fkey FOREIGN KEY (requester_id) REFERENCES penfii.users(id);

CREATE FUNCTION penfii.tickets_default_requester() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF NEW.requester_id IS NULL THEN
        NEW.requester_id := NEW.created_by;
    END IF;
    RETURN NEW;
END;
$$;

-- Runs before the NOT NULL check, so a writer that does not know the column still produces a valid row.
CREATE TRIGGER tickets_default_requester BEFORE INSERT ON penfii.tickets FOR EACH ROW EXECUTE FUNCTION penfii.tickets_default_requester();

-- ===== which Ticket fields the detail shows, and in what order =====

-- One row per Workspace, written by a Workspace owner or admin. No row means the built-in layout (every field
-- shown, in the built-in order). `items` is the ordered list of {key, visible}; the groups are fixed by the
-- product. Hiding a field changes what the detail shows and nothing else.
CREATE TABLE penfii.workspace_ticket_fields (
    workspace_id uuid NOT NULL,
    version bigint DEFAULT 1 NOT NULL,
    items jsonb NOT NULL,
    updated_by uuid NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workspace_ticket_fields_pkey PRIMARY KEY (workspace_id),
    CONSTRAINT workspace_ticket_fields_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES penfii.workspaces(id),
    CONSTRAINT workspace_ticket_fields_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES penfii.users(id)
);

-- ===== where a copied Ticket came from =====

-- A copy is an independent Ticket; this row only remembers its source. It is shown to someone who can read
-- the source now, and neither grants nor narrows access to either Ticket.
CREATE TABLE penfii.ticket_copies (
    ticket_id uuid NOT NULL,
    source_ticket_id uuid NOT NULL,
    source_project_id uuid NOT NULL,
    copied_by uuid NOT NULL,
    copied_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ticket_copies_pkey PRIMARY KEY (ticket_id),
    CONSTRAINT ticket_copies_ticket_id_fkey FOREIGN KEY (ticket_id) REFERENCES penfii.tickets(id),
    CONSTRAINT ticket_copies_source_ticket_id_fkey FOREIGN KEY (source_ticket_id) REFERENCES penfii.tickets(id),
    CONSTRAINT ticket_copies_copied_by_fkey FOREIGN KEY (copied_by) REFERENCES penfii.users(id)
);

CREATE INDEX ticket_copies_source_ticket_id_idx ON penfii.ticket_copies (source_ticket_id);

-- ===== previous keys of a moved Ticket =====

-- A Ticket keeps its id when it moves to another Project and gets a new key there. Each key it had before stays
-- here, so the old key still finds it. A key is never given out again, and a row is never removed by the product.
CREATE TABLE penfii.ticket_key_aliases (
    workspace_id uuid NOT NULL,
    alias_key text NOT NULL,
    ticket_id uuid NOT NULL,
    from_project_id uuid NOT NULL,
    moved_at timestamp with time zone DEFAULT now() NOT NULL,
    moved_by uuid NOT NULL,
    CONSTRAINT ticket_key_aliases_pkey PRIMARY KEY (workspace_id, alias_key),
    CONSTRAINT ticket_key_aliases_ticket_id_fkey FOREIGN KEY (ticket_id) REFERENCES penfii.tickets(id),
    CONSTRAINT ticket_key_aliases_from_project_id_fkey FOREIGN KEY (from_project_id) REFERENCES penfii.projects(id),
    CONSTRAINT ticket_key_aliases_moved_by_fkey FOREIGN KEY (moved_by) REFERENCES penfii.users(id)
);

CREATE INDEX ticket_key_aliases_ticket_id_idx ON penfii.ticket_key_aliases (ticket_id);

-- ===== workflow: transitions and rules =====

-- PFI-060/062/063/064: Workflow modes, named transitions with rules, and admin drafts.

-- ===== workflow mode =====
-- FLEXIBLE keeps the rule every project had: a source State with at least one registered transition is
-- restricted to those transitions, a source State without one moves freely. CONTROLLED allows explicit
-- transitions only. Every existing Project is FLEXIBLE, so no project changes how it behaves.

ALTER TABLE penfii.workflows
    ADD COLUMN mode text DEFAULT 'FLEXIBLE' NOT NULL,
    ADD COLUMN updated_at timestamp with time zone DEFAULT now() NOT NULL,
    ADD COLUMN updated_by uuid,
    ADD CONSTRAINT workflows_mode_check CHECK ((mode = ANY (ARRAY['FLEXIBLE'::text, 'CONTROLLED'::text]))),
    ADD CONSTRAINT workflows_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES penfii.users(id);

-- ===== named transitions =====
-- A transition gets an id, a name, an optional "all States" source (from_status_id NULL), optional Ticket
-- type / hierarchy filters and its admin rules (`rules`, validated by the server). Existing rows keep their
-- meaning: from-specific, no filter, no rules.

ALTER TABLE penfii.workflow_transitions
    ADD COLUMN id uuid,
    ADD COLUMN project_id uuid,
    ADD COLUMN name text,
    ADD COLUMN type_ids uuid[],
    ADD COLUMN hierarchy_kinds text[],
    ADD COLUMN rules jsonb DEFAULT '[]'::jsonb NOT NULL,
    ADD COLUMN "position" integer DEFAULT 0 NOT NULL,
    ADD COLUMN created_at timestamp with time zone DEFAULT now() NOT NULL,
    ADD COLUMN updated_at timestamp with time zone DEFAULT now() NOT NULL;

WITH named AS (
    SELECT t.from_status_id,
           t.to_status_id,
           f.project_id,
           f.name || ' → ' || s.name AS base,
           row_number() OVER (PARTITION BY f.project_id, lower(f.name || ' → ' || s.name)
                              ORDER BY f.position, s.position, t.from_status_id, t.to_status_id) AS dup,
           row_number() OVER (PARTITION BY f.project_id
                              ORDER BY f.position, s.position, t.from_status_id, t.to_status_id) AS pos
      FROM penfii.workflow_transitions t
      JOIN penfii.workflow_statuses f ON f.id = t.from_status_id
      JOIN penfii.workflow_statuses s ON s.id = t.to_status_id
)
UPDATE penfii.workflow_transitions t
   SET id = gen_random_uuid(),
       project_id = n.project_id,
       name = CASE WHEN n.dup = 1 THEN n.base ELSE n.base || ' (' || n.dup || ')' END,
       "position" = n.pos
  FROM named n
 WHERE t.from_status_id = n.from_status_id AND t.to_status_id = n.to_status_id;

ALTER TABLE penfii.workflow_transitions
    DROP CONSTRAINT workflow_transitions_pkey,
    DROP CONSTRAINT workflow_transitions_check;

ALTER TABLE penfii.workflow_transitions
    ALTER COLUMN id SET NOT NULL,
    ALTER COLUMN id SET DEFAULT gen_random_uuid(),
    ALTER COLUMN project_id SET NOT NULL,
    ALTER COLUMN name SET NOT NULL,
    ALTER COLUMN from_status_id DROP NOT NULL,
    ADD CONSTRAINT workflow_transitions_pkey PRIMARY KEY (id),
    ADD CONSTRAINT workflow_transitions_check CHECK (((from_status_id IS NULL) OR (from_status_id <> to_status_id))),
    ADD CONSTRAINT workflow_transitions_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 80))),
    ADD CONSTRAINT workflow_transitions_rules_check CHECK (((jsonb_typeof(rules) = 'array'::text) AND (pg_column_size(rules) <= 16384))),
    ADD CONSTRAINT workflow_transitions_hierarchy_check CHECK (((hierarchy_kinds IS NULL) OR (hierarchy_kinds <@ ARRAY['EPIC'::text, 'TASK'::text, 'SUBTASK'::text]))),
    ADD CONSTRAINT workflow_transitions_project_id_fkey FOREIGN KEY (project_id) REFERENCES penfii.workflows(project_id);

CREATE UNIQUE INDEX workflow_transitions_name_idx ON penfii.workflow_transitions USING btree (project_id, lower(name));
CREATE INDEX workflow_transitions_from_idx ON penfii.workflow_transitions USING btree (from_status_id);
CREATE INDEX workflow_transitions_to_idx ON penfii.workflow_transitions USING btree (to_status_id);
CREATE INDEX workflow_transitions_project_idx ON penfii.workflow_transitions USING btree (project_id, "position");

-- ===== drafts =====
-- One private draft per Project admin: the mode and the transitions the admin is editing, on top of the
-- Workflow version it was started from. It is never applied as it is: apply validates it again.

CREATE TABLE penfii.workflow_drafts (
    project_id uuid NOT NULL,
    author_id uuid NOT NULL,
    base_version bigint NOT NULL,
    body jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workflow_drafts_pkey PRIMARY KEY (project_id, author_id),
    CONSTRAINT workflow_drafts_body_check CHECK (((jsonb_typeof(body) = 'object'::text) AND (pg_column_size(body) <= 262144))),
    CONSTRAINT workflow_drafts_project_id_fkey FOREIGN KEY (project_id) REFERENCES penfii.workflows(project_id),
    CONSTRAINT workflow_drafts_author_id_fkey FOREIGN KEY (author_id) REFERENCES penfii.users(id)
);

-- ===== automation =====

-- Automation (PFI-066 .. 073): rules, versions, approvals, and the logical "Penfii Automation" actor.

-- ===== the logical actor =====

-- Like an integration actor: a user row that authors what automation writes. It is not a member of the
-- Workspace, has no credentials and is excluded from pickers and the directory.
ALTER TABLE penfii.users DROP CONSTRAINT users_kind_chk;
ALTER TABLE penfii.users
    ADD CONSTRAINT users_kind_chk CHECK ((kind = ANY (ARRAY['HUMAN'::text, 'INTEGRATION'::text, 'AUTOMATION'::text])));

CREATE OR REPLACE FUNCTION penfii.reject_integration_membership() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM penfii.users u
        WHERE u.id = NEW.user_id AND u.kind IN ('INTEGRATION', 'AUTOMATION')
    ) THEN
        RAISE EXCEPTION 'integration and automation actors cannot be members'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

-- A revision written by a rule names the logical actor and, in `initiated_by_user_id`, the approver.
ALTER TABLE penfii.ticket_revisions DROP CONSTRAINT ticket_revisions_actor_kind_check;
ALTER TABLE penfii.ticket_revisions
    ADD CONSTRAINT ticket_revisions_actor_kind_check CHECK ((actor_kind = ANY (ARRAY['USER'::text, 'SYSTEM'::text, 'AUTOMATION'::text])));

CREATE TABLE penfii.automation_actors (
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT automation_actors_pkey PRIMARY KEY (workspace_id),
    CONSTRAINT automation_actors_user_key UNIQUE (user_id),
    CONSTRAINT automation_actors_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES penfii.workspaces(id),
    CONSTRAINT automation_actors_user_id_fkey FOREIGN KEY (user_id) REFERENCES penfii.users(id)
);

-- ===== rules =====

-- One row per rule. `PROJECT` rules live in one Project's settings, `WORKSPACE` rules list their Projects
-- in the approved scope. The owner is the person answerable for the rule; the approver is whoever activated
-- a version (see automation_approvals). `trigger_kind` / `event_kind` repeat the active version's trigger so
-- the event consumer can find rules with one index; they are NULL while no version is active.
CREATE TABLE penfii.automation_rules (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    scope_kind text NOT NULL,
    project_id uuid,
    name text NOT NULL,
    description text,
    owner_user_id uuid NOT NULL,
    state text DEFAULT 'DRAFT' NOT NULL,
    suspended_reason text,
    active_version_id uuid,
    approval_id uuid,
    trigger_kind text,
    event_kind text,
    draft_revision integer DEFAULT 1 NOT NULL,
    consecutive_failures integer DEFAULT 0 NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT automation_rules_pkey PRIMARY KEY (id),
    CONSTRAINT automation_rules_scope_chk CHECK (
        (scope_kind = 'PROJECT' AND project_id IS NOT NULL) OR (scope_kind = 'WORKSPACE' AND project_id IS NULL)),
    CONSTRAINT automation_rules_state_chk CHECK (state IN ('DRAFT', 'ACTIVE', 'DISABLED', 'SUSPENDED', 'DELETED')),
    CONSTRAINT automation_rules_suspended_chk CHECK (
        suspended_reason IS NULL OR suspended_reason IN ('APPROVAL_LOST', 'REPEATED_FAILURES', 'SCOPE_INVALID', 'TRANSITION_REMOVED')),
    CONSTRAINT automation_rules_name_chk CHECK (char_length(name) BETWEEN 1 AND 120),
    CONSTRAINT automation_rules_description_chk CHECK (description IS NULL OR char_length(description) <= 2000),
    CONSTRAINT automation_rules_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES penfii.workspaces(id),
    CONSTRAINT automation_rules_project_id_fkey FOREIGN KEY (project_id) REFERENCES penfii.projects(id),
    CONSTRAINT automation_rules_owner_fkey FOREIGN KEY (owner_user_id) REFERENCES penfii.users(id),
    CONSTRAINT automation_rules_created_by_fkey FOREIGN KEY (created_by) REFERENCES penfii.users(id)
);

CREATE INDEX automation_rules_workspace_idx ON penfii.automation_rules (workspace_id, state);
CREATE INDEX automation_rules_project_idx ON penfii.automation_rules (project_id) WHERE project_id IS NOT NULL;
CREATE INDEX automation_rules_trigger_idx ON penfii.automation_rules (workspace_id, event_kind) WHERE state = 'ACTIVE';

-- The single editable DRAFT of a rule, and its immutable PUBLISHED versions (v1, v2, ...). A version holds the
-- definition JSON (trigger, branches, settings) exactly as it was activated.
CREATE TABLE penfii.automation_rule_versions (
    id uuid NOT NULL,
    rule_id uuid NOT NULL,
    kind text NOT NULL,
    version_no integer,
    definition jsonb NOT NULL,
    definition_hash text NOT NULL,
    validated_at timestamp with time zone,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    activated_at timestamp with time zone,
    CONSTRAINT automation_rule_versions_pkey PRIMARY KEY (id),
    CONSTRAINT automation_rule_versions_kind_chk CHECK (
        (kind = 'DRAFT' AND version_no IS NULL) OR (kind = 'PUBLISHED' AND version_no IS NOT NULL AND version_no >= 1)),
    CONSTRAINT automation_rule_versions_rule_id_fkey FOREIGN KEY (rule_id) REFERENCES penfii.automation_rules(id),
    CONSTRAINT automation_rule_versions_created_by_fkey FOREIGN KEY (created_by) REFERENCES penfii.users(id)
);

CREATE UNIQUE INDEX automation_rule_versions_no_idx ON penfii.automation_rule_versions (rule_id, version_no) WHERE kind = 'PUBLISHED';
CREATE UNIQUE INDEX automation_rule_versions_draft_idx ON penfii.automation_rule_versions (rule_id) WHERE kind = 'DRAFT';

-- Who approved which version for which scope. A re-approval (after the approver lost authority) adds a row for
-- the same version; the older rows stay so a run can name the approval it ran under. `approved_scope` is
-- {"projectIds": [...], "channelIds": [...], "disclosureChannelIds": [...]}.
CREATE TABLE penfii.automation_approvals (
    id uuid NOT NULL,
    rule_id uuid NOT NULL,
    version_id uuid NOT NULL,
    approver_user_id uuid NOT NULL,
    kind text NOT NULL,
    approved_scope jsonb NOT NULL,
    scope_hash text NOT NULL,
    approved_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT automation_approvals_pkey PRIMARY KEY (id),
    CONSTRAINT automation_approvals_kind_chk CHECK (kind IN ('ACTIVATION', 'REAPPROVAL')),
    CONSTRAINT automation_approvals_rule_id_fkey FOREIGN KEY (rule_id) REFERENCES penfii.automation_rules(id),
    CONSTRAINT automation_approvals_version_id_fkey FOREIGN KEY (version_id) REFERENCES penfii.automation_rule_versions(id),
    CONSTRAINT automation_approvals_approver_fkey FOREIGN KEY (approver_user_id) REFERENCES penfii.users(id)
);

CREATE INDEX automation_approvals_rule_idx ON penfii.automation_approvals (rule_id, approved_at DESC);

ALTER TABLE penfii.automation_rules
    ADD CONSTRAINT automation_rules_active_version_fkey FOREIGN KEY (active_version_id) REFERENCES penfii.automation_rule_versions(id),
    ADD CONSTRAINT automation_rules_approval_fkey FOREIGN KEY (approval_id) REFERENCES penfii.automation_approvals(id);

-- ===== runs =====

-- One run = one rule version reacting to one trigger for one target. The consumer inserts it (QUEUED) when an
-- event matches; `dedupe_key` makes that idempotent (a redelivered event, or one command that emitted two kinds, never
-- queues twice). The runner claims it with a lease and executes the steps outside any transaction.
-- `ordering_key` serialises the runs of one rule on one ticket in event order. `lineage` lists the rules that led
-- to this run (outermost first) so a chain can be cut when it loops.
CREATE TABLE penfii.automation_runs (
    id uuid NOT NULL,
    seq bigint GENERATED ALWAYS AS IDENTITY,
    workspace_id uuid NOT NULL,
    rule_id uuid NOT NULL,
    version_id uuid NOT NULL,
    approval_id uuid,
    trigger_kind text NOT NULL,
    dedupe_key text NOT NULL,
    event_id uuid,
    event_kind text,
    trigger_actor_user_id uuid,
    target_ticket_id uuid,
    target_project_id uuid,
    ordering_key text,
    state text DEFAULT 'QUEUED' NOT NULL,
    state_reason text,
    depth integer DEFAULT 0 NOT NULL,
    lineage uuid[] DEFAULT '{}' NOT NULL,
    context jsonb DEFAULT '{}' NOT NULL,
    condition_result jsonb,
    branch_index integer,
    attempts integer DEFAULT 0 NOT NULL,
    lease_token uuid,
    lease_until timestamp with time zone,
    available_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    started_at timestamp with time zone,
    finished_at timestamp with time zone,
    CONSTRAINT automation_runs_pkey PRIMARY KEY (id),
    CONSTRAINT automation_runs_dedupe_key UNIQUE (rule_id, dedupe_key),
    CONSTRAINT automation_runs_trigger_chk CHECK (trigger_kind IN ('EVENT', 'SCHEDULE', 'DUE_DATE', 'MANUAL')),
    CONSTRAINT automation_runs_state_chk CHECK (state IN (
        'QUEUED', 'RUNNING', 'SUCCEEDED', 'NO_MATCH', 'PARTIAL', 'FAILED',
        'BLOCKED_PERMISSION', 'BLOCKED_WORKFLOW', 'BLOCKED_MAPPING', 'BLOCKED_LOOP', 'SKIPPED', 'CANCELED')),
    CONSTRAINT automation_runs_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES penfii.workspaces(id),
    CONSTRAINT automation_runs_rule_id_fkey FOREIGN KEY (rule_id) REFERENCES penfii.automation_rules(id),
    CONSTRAINT automation_runs_version_id_fkey FOREIGN KEY (version_id) REFERENCES penfii.automation_rule_versions(id),
    CONSTRAINT automation_runs_approval_id_fkey FOREIGN KEY (approval_id) REFERENCES penfii.automation_approvals(id),
    CONSTRAINT automation_runs_event_id_fkey FOREIGN KEY (event_id) REFERENCES penfii.domain_events(event_id)
);

CREATE INDEX automation_runs_claim_idx ON penfii.automation_runs (available_at, seq) WHERE state IN ('QUEUED', 'RUNNING');
CREATE INDEX automation_runs_rule_idx ON penfii.automation_runs (rule_id, created_at DESC);
CREATE INDEX automation_runs_workspace_idx ON penfii.automation_runs (workspace_id, created_at DESC);
CREATE INDEX automation_runs_ordering_idx ON penfii.automation_runs (ordering_key, seq) WHERE state IN ('QUEUED', 'RUNNING');
CREATE INDEX automation_runs_ticket_idx ON penfii.automation_runs (target_ticket_id, created_at DESC) WHERE target_ticket_id IS NOT NULL;

-- The actions of a run, in order. `idempotency_key` (auto:<run>:<step>) is what the command was given, so after a
-- crash `penfii.commands` tells exactly whether the step took effect. `result_refs` holds what the step made
-- (a created ticket, a comment) for later steps and the history. `error_detail` is a code-level text only.
CREATE TABLE penfii.automation_run_steps (
    run_id uuid NOT NULL,
    step_no integer NOT NULL,
    branch_index integer NOT NULL,
    action_kind text NOT NULL,
    params jsonb NOT NULL,
    params_resolved jsonb,
    state text DEFAULT 'PENDING' NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    idempotency_key text NOT NULL,
    target_ticket_id uuid,
    result_refs jsonb DEFAULT '{}' NOT NULL,
    error_code text,
    error_detail text,
    started_at timestamp with time zone,
    finished_at timestamp with time zone,
    CONSTRAINT automation_run_steps_pkey PRIMARY KEY (run_id, step_no),
    CONSTRAINT automation_run_steps_state_chk CHECK (state IN (
        'PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'BLOCKED', 'SKIPPED', 'CANCELED')),
    CONSTRAINT automation_run_steps_run_id_fkey FOREIGN KEY (run_id) REFERENCES penfii.automation_runs(id)
);

-- ===== schedules =====

-- Where the schedule worker has looked up to for a rule with a SCHEDULE or DUE_DATE trigger. Occurrences between
-- `evaluated_until` and now are the ones that came due (and, after downtime, the missed ones the policy decides on).
-- A run's `dedupe_key` names the occurrence, so a repeated pass or a second worker never fires one twice.
CREATE TABLE penfii.automation_schedules (
    rule_id uuid NOT NULL,
    version_id uuid NOT NULL,
    evaluated_until timestamp with time zone NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT automation_schedules_pkey PRIMARY KEY (rule_id),
    CONSTRAINT automation_schedules_rule_id_fkey FOREIGN KEY (rule_id) REFERENCES penfii.automation_rules(id),
    CONSTRAINT automation_schedules_version_id_fkey FOREIGN KEY (version_id) REFERENCES penfii.automation_rule_versions(id)
);

-- ===== knowledge: documents and backreferences =====

-- Doc home (PFI-076..081): a person's own "opened" history and key docs as Project pins.

-- Which docs a person opened, newest first. One row per person and doc, holding only the latest time and a count:
-- it is not a log. Only the person it belongs to reads it. The sweeper keeps the latest 200 rows per person and
-- Workspace and drops rows older than 180 days.
CREATE TABLE penfii.doc_views (
    user_id uuid NOT NULL,
    page_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    last_viewed_at timestamp with time zone DEFAULT now() NOT NULL,
    view_count integer DEFAULT 1 NOT NULL,
    CONSTRAINT doc_views_pkey PRIMARY KEY (user_id, page_id),
    CONSTRAINT doc_views_count_check CHECK ((view_count >= 1)),
    CONSTRAINT doc_views_user_id_fkey FOREIGN KEY (user_id) REFERENCES penfii.users(id),
    CONSTRAINT doc_views_page_id_fkey FOREIGN KEY (page_id) REFERENCES penfii.doc_pages(id) ON DELETE CASCADE,
    CONSTRAINT doc_views_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES penfii.workspaces(id)
);

CREATE INDEX doc_views_user_idx ON penfii.doc_views USING btree (user_id, workspace_id, last_viewed_at DESC, page_id);

-- A key doc is a pin of a third kind, managed like the existing pins.
ALTER TABLE penfii.project_pins ADD COLUMN doc_id uuid;
ALTER TABLE penfii.project_pins ADD CONSTRAINT project_pins_doc_id_fkey FOREIGN KEY (doc_id) REFERENCES penfii.doc_pages(id) ON DELETE CASCADE;
ALTER TABLE penfii.project_pins DROP CONSTRAINT project_pins_check;
ALTER TABLE penfii.project_pins DROP CONSTRAINT project_pins_kind_check;
ALTER TABLE penfii.project_pins ADD CONSTRAINT project_pins_kind_check CHECK ((kind = ANY (ARRAY['TICKET'::text, 'URL'::text, 'DOC'::text])));
ALTER TABLE penfii.project_pins ADD CONSTRAINT project_pins_check CHECK (
    ((kind = 'TICKET') AND (ticket_id IS NOT NULL) AND (url IS NULL) AND (doc_id IS NULL))
    OR ((kind = 'URL') AND (url IS NOT NULL) AND (ticket_id IS NULL) AND (doc_id IS NULL))
    OR ((kind = 'DOC') AND (doc_id IS NOT NULL) AND (ticket_id IS NULL) AND (url IS NULL)));

CREATE UNIQUE INDEX project_pins_doc_idx ON penfii.project_pins USING btree (project_id, doc_id) WHERE (doc_id IS NOT NULL);

-- The org activity feed reads doc events by Workspace and time; the existing indexes are per target and by seq.
CREATE INDEX domain_events_doc_feed_idx ON penfii.domain_events USING btree (workspace_id, occurred_at DESC, seq DESC)
    WHERE ((target_kind = 'DOC') AND (event_kind = ANY (ARRAY['doc.created'::text, 'doc.updated'::text, 'doc.version_created'::text, 'doc.comment_created'::text])));
CREATE INDEX doc_comments_author_idx ON penfii.doc_comments USING btree (author_id, created_at DESC) WHERE (deleted_at IS NULL);

-- PFI-095: which Docs and Tickets really point at a Doc. One row per (source, target): the source object counts once however
-- often it refers to the target, in its body, description or comments. It is derived (rebuilt per source by the server);
-- a link that is only plain text or an external URL never produces a row.
CREATE TABLE penfii.doc_backrefs (
    target_doc_id uuid NOT NULL,
    source_kind text NOT NULL,
    source_id uuid NOT NULL,
    CONSTRAINT doc_backrefs_pkey PRIMARY KEY (target_doc_id, source_kind, source_id),
    CONSTRAINT doc_backrefs_kind_check CHECK ((source_kind = ANY (ARRAY['DOC'::text, 'TICKET'::text])))
);
CREATE INDEX doc_backrefs_source_idx ON penfii.doc_backrefs USING btree (source_kind, source_id);

-- Existing rows get their rows after the Markdown conversion: `admin-cli migrate` rebuilds the table from the Markdown of every
-- Doc and Ticket (`docs::backrefs`), so the rule has one definition (`mdderive::backref_targets`).

-- Markdown-first content (PFI-097). Every body is one TEXT column of Markdown, written exactly as sent. The old JSON
-- columns stay until the release has been verified and are never read once the row has its Markdown: new writes fill the
-- `*_md` column and leave the old column at an empty object. `admin-cli migrate` converts the existing rows after this
-- file (batched, retry-safe, in Rust) and `core-api` refuses to start while a row still has no Markdown.
ALTER TABLE penfii.doc_pages ADD COLUMN content_md text;
ALTER TABLE penfii.doc_versions ADD COLUMN content_md text;
ALTER TABLE penfii.doc_templates ADD COLUMN content_md text;
ALTER TABLE penfii.doc_comments ADD COLUMN body_md text;
ALTER TABLE penfii.tickets ADD COLUMN description_md text;
ALTER TABLE penfii.ticket_comments ADD COLUMN body_md text;
ALTER TABLE penfii.messages ADD COLUMN body_md text;
ALTER TABLE penfii.message_versions ADD COLUMN body_md text;

-- The conversion fills `content_md` and recomputes `content_hash` of a version that has none yet; a version is
-- otherwise as immutable as before.
CREATE OR REPLACE FUNCTION penfii.doc_versions_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.content_md IS NULL AND NEW.content_md IS NOT NULL
       AND (to_jsonb(NEW) - 'content_md' - 'content_hash' - 'content_schema_version')
         = (to_jsonb(OLD) - 'content_md' - 'content_hash' - 'content_schema_version') THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'doc_versions rows are immutable';
END;
$$;

-- A doc comment revision binds restricted reference placeholders to one edit.
ALTER TABLE penfii.doc_comments ADD COLUMN version bigint NOT NULL DEFAULT 1;

-- ===== PFI-103: the old shapes go =====

-- Live co-editing (Yjs) is removed, but its tables (`doc_collab_state`, `doc_collab_updates`) stay until the last step of
-- `admin-cli migrate`: that step first refuses when a page holds edits that were never saved to it, and drops them only after
-- the Markdown conversion is complete (`markdown_migration`).

-- Nothing writes the old JSON columns any more (every body is `*_md`), so a new row must not need a value for them. The
-- columns are dropped by the same last step (`markdown_migration::drop_legacy_columns`), which also makes the `*_md`
-- columns NOT NULL.
ALTER TABLE penfii.doc_pages ALTER COLUMN content SET DEFAULT '{}'::jsonb, ALTER COLUMN content_schema_version SET DEFAULT 2;
ALTER TABLE penfii.doc_versions ALTER COLUMN content SET DEFAULT '{}'::jsonb, ALTER COLUMN content_schema_version SET DEFAULT 2;
ALTER TABLE penfii.doc_templates ALTER COLUMN content SET DEFAULT '{}'::jsonb, ALTER COLUMN content_schema_version SET DEFAULT 2;
ALTER TABLE penfii.doc_comments ALTER COLUMN body SET DEFAULT '{}'::jsonb;
ALTER TABLE penfii.tickets ALTER COLUMN description_schema_version SET DEFAULT 2;
ALTER TABLE penfii.ticket_comments ALTER COLUMN body SET DEFAULT '{}'::jsonb, ALTER COLUMN body_schema_version SET DEFAULT 2;
ALTER TABLE penfii.messages ALTER COLUMN body SET DEFAULT '{}'::jsonb, ALTER COLUMN body_schema_version SET DEFAULT 2;
ALTER TABLE penfii.message_versions ALTER COLUMN body SET DEFAULT '{}'::jsonb, ALTER COLUMN body_schema_version SET DEFAULT 2;

-- ===== knowledge: Doc template versions =====

-- Doc templates can be edited (M33, PFI-100 #3). A template has a version: an edit names the version it was made from,
-- so two people changing one template never overwrite each other, and the references a reader cannot see are hidden
-- with tokens bound to that version (as for comments). Every existing template starts at version 1, the revision
-- its hidden references were issued for until now.
ALTER TABLE penfii.doc_templates ADD COLUMN version bigint NOT NULL DEFAULT 1;
ALTER TABLE penfii.doc_templates ADD COLUMN updated_at timestamp with time zone;

-- ===== automation: the tickets behind a step's text =====

-- A step of an Automation run keeps the tickets whose data went into its text but whose ids are not in it: the hits of
-- the rule's search, when the step's text uses `{{search.*}}`. The run history shows that text only to a viewer who
-- may read every one of them (PFI-071 #6). Older steps have none: they were written before a step could say so.
ALTER TABLE penfii.automation_run_steps ADD COLUMN source_ticket_ids uuid[] NOT NULL DEFAULT '{}';

-- ===== knowledge: Doc home reads by index =====

-- Doc home reads (PFI-080/081), measured on 2M events (docs/design/doc-home.md, "Measured"). Each index is partial: it
-- holds Doc events only, of the kinds the home reads.
-- The activity feed of one Project reads the newest feed events of each page now in that Project.
CREATE INDEX domain_events_doc_target_feed_idx ON penfii.domain_events USING btree (target_id, occurred_at DESC, seq DESC)
    WHERE ((target_kind = 'DOC') AND (event_kind = ANY (ARRAY['doc.created'::text, 'doc.updated'::text, 'doc.version_created'::text, 'doc.comment_created'::text])));
-- A person's own edits: every content change names its writers in facts.editorIds (the actor among them).
CREATE INDEX domain_events_doc_editors_idx ON penfii.domain_events USING gin ((facts -> 'editorIds'))
    WHERE ((target_kind = 'DOC') AND (event_kind = 'doc.updated'));
-- The pages a person made.
CREATE INDEX domain_events_doc_creator_idx ON penfii.domain_events USING btree (actor_user_id, occurred_at DESC)
    WHERE ((target_kind = 'DOC') AND (event_kind = 'doc.created'));

-- ===== one-time data steps of `admin-cli migrate` =====

-- Progress of the one-time data steps that `admin-cli migrate` runs after the schema (PFI-106: the short text fields that were
-- plain text become Markdown). A step reads its cursor here, so a crashed run resumes where it stopped and a finished step is
-- never run again: text written after it, which is already Markdown, is never changed.
CREATE TABLE penfii.data_steps (
    name text PRIMARY KEY,
    cursor uuid,
    completed_at timestamp with time zone
);

-- ===== permissions: one gate per Workspace for automation steps and permission changes =====

-- PFI-119 (F4): a permission change and an Automation step's write never interleave inside one Workspace.
--
-- An Automation step checks what its approver and its readers may do, then writes, in one transaction at READ COMMITTED.
-- Nothing stopped a change of those permissions from committing between the check and the commit of the write, so a
-- step could write for an approver, or deliver to a reader, that a committed change had already excluded.
--
-- One advisory lock per Workspace orders the two. A step takes it EXCLUSIVE before its first permission read
-- (`platform::step_gate`, held to the end of its transaction). A change to a row that decides who may read or write takes
-- it SHARED here, before the change commits. So a change that committed first is seen by the step's checks, and a step
-- that is writing makes the change wait for its commit. Changes do not wait for one another, and a step never waits for
-- another Workspace.
--
-- The triggers sit on the tables the permission reads use (`project_role`, `penfii.in_share_scope`, `CHANNEL_READABLE`,
-- `visibility::ticket_readable_sql`), so every writer of those rows takes the lock, present and future.

CREATE FUNCTION penfii.permission_gate_key(p_workspace uuid) RETURNS bigint
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$ SELECT hashtextextended('penfii.permission_gate:' || p_workspace::text, 0) $$;

CREATE FUNCTION penfii.permission_changed() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    r record;
    ws uuid;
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
        PERFORM pg_advisory_xact_lock_shared(penfii.permission_gate_key(ws));
    END IF;
    RETURN r;
END
$$;

CREATE TRIGGER permission_gate BEFORE INSERT OR UPDATE OR DELETE ON penfii.workspace_members
    FOR EACH ROW EXECUTE FUNCTION penfii.permission_changed();
CREATE TRIGGER permission_gate BEFORE INSERT OR UPDATE OR DELETE ON penfii.channel_members
    FOR EACH ROW EXECUTE FUNCTION penfii.permission_changed();
CREATE TRIGGER permission_gate BEFORE INSERT OR UPDATE OR DELETE ON penfii.project_user_grants
    FOR EACH ROW EXECUTE FUNCTION penfii.permission_changed();
CREATE TRIGGER permission_gate BEFORE INSERT OR UPDATE OR DELETE ON penfii.project_group_grants
    FOR EACH ROW EXECUTE FUNCTION penfii.permission_changed();
CREATE TRIGGER permission_gate BEFORE INSERT OR UPDATE OR DELETE ON penfii.project_teams
    FOR EACH ROW EXECUTE FUNCTION penfii.permission_changed();
CREATE TRIGGER permission_gate BEFORE INSERT OR UPDATE OR DELETE ON penfii.team_members
    FOR EACH ROW EXECUTE FUNCTION penfii.permission_changed();
CREATE TRIGGER permission_gate BEFORE INSERT OR UPDATE OR DELETE ON penfii.group_members
    FOR EACH ROW EXECUTE FUNCTION penfii.permission_changed();
CREATE TRIGGER permission_gate BEFORE INSERT OR UPDATE OR DELETE ON penfii.groups
    FOR EACH ROW EXECUTE FUNCTION penfii.permission_changed();
CREATE TRIGGER permission_gate BEFORE INSERT OR UPDATE OR DELETE ON penfii.dm_members
    FOR EACH ROW EXECUTE FUNCTION penfii.permission_changed();
-- An archived Team's channels and an archived Project take no writes.
CREATE TRIGGER permission_gate BEFORE UPDATE ON penfii.teams
    FOR EACH ROW WHEN (OLD.archived_at IS DISTINCT FROM NEW.archived_at)
    EXECUTE FUNCTION penfii.permission_changed();
CREATE TRIGGER permission_gate BEFORE UPDATE ON penfii.projects
    FOR EACH ROW WHEN (OLD.archived_at IS DISTINCT FROM NEW.archived_at)
    EXECUTE FUNCTION penfii.permission_changed();
-- A channel's visibility, Project and Team decide who reads it; a new channel has no readers yet.
CREATE TRIGGER permission_gate BEFORE UPDATE OR DELETE ON penfii.channels
    FOR EACH ROW EXECUTE FUNCTION penfii.permission_changed();
-- A Ticket's Project and origin channel gate who reads it; the trash and purge make it readable by nobody.
CREATE TRIGGER permission_gate BEFORE UPDATE ON penfii.tickets
    FOR EACH ROW
    WHEN (OLD.project_id IS DISTINCT FROM NEW.project_id
       OR OLD.channel_id IS DISTINCT FROM NEW.channel_id
       OR OLD.trashed_at IS DISTINCT FROM NEW.trashed_at
       OR OLD.purged_at IS DISTINCT FROM NEW.purged_at)
    EXECUTE FUNCTION penfii.permission_changed();

-- A disabled account is not an approver that can act. The step reads `users.disabled_at` inside the gate, so disabling an
-- account takes the gate of every Workspace the account belongs to (the services take it first; this is the safety net).
CREATE FUNCTION penfii.account_permission_changed() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    w uuid;
BEGIN
    FOR w IN SELECT DISTINCT workspace_id FROM penfii.workspace_members WHERE user_id = NEW.id ORDER BY 1 LOOP
        PERFORM pg_advisory_xact_lock_shared(penfii.permission_gate_key(w));
    END LOOP;
    RETURN NEW;
END
$$;

CREATE TRIGGER permission_gate BEFORE UPDATE ON penfii.users
    FOR EACH ROW WHEN (OLD.disabled_at IS DISTINCT FROM NEW.disabled_at)
    EXECUTE FUNCTION penfii.account_permission_changed();
