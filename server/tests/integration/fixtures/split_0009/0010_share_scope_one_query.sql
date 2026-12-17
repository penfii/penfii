-- `penfii.in_share_scope` as one query again. 0009 wrote it as the trash check plus a call of `penfii.has_project_role`. PostgreSQL
-- does not inline either function where they are used (a row filter of a list), and a SQL function that calls another SQL
-- function plans that inner call again on every row. Measured on a copy of a dev instance (881 Projects, 1,497 channels,
-- PostgreSQL 17.8): the Space read's `in_share_scope` filter over the Projects of a Workspace took 119 ms instead of 9 ms, and
-- the Space read as a whole 420 ms instead of 50 ms, with the same answers for all 43,317 Project and channel pairs of its
-- members. This body is the 0009 rule written out: no Project, or a Project in the trash, has no people; otherwise the
-- grants of `has_project_role` (0009, unchanged and still used where the people of a trashed Project are needed) and, for a
-- Team's channel, the Team's membership. `migrations::in_share_scope_calls_no_other_function` keeps it one query.
CREATE OR REPLACE FUNCTION penfii.in_share_scope(p_project uuid, p_team uuid, p_user uuid) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$ SELECT p_project IS NOT NULL AND NOT EXISTS (SELECT 1 FROM penfii.projects tp WHERE tp.id = p_project AND tp.trashed_at IS NOT NULL) AND (EXISTS (SELECT 1 FROM penfii.project_user_grants g WHERE g.project_id = p_project AND g.user_id = p_user) OR EXISTS (SELECT 1 FROM penfii.project_teams pt JOIN penfii.team_members tm ON tm.team_id = pt.team_id WHERE pt.project_id = p_project AND pt.access_role IS NOT NULL AND tm.user_id = p_user) OR EXISTS (SELECT 1 FROM penfii.project_group_grants pg JOIN penfii.groups gr ON gr.id = pg.group_id AND gr.deleted_at IS NULL LEFT JOIN penfii.group_members gm ON gm.group_id = gr.id LEFT JOIN penfii.team_members tm ON tm.team_id = gr.system_team_id WHERE pg.project_id = p_project AND (gm.user_id = p_user OR tm.user_id = p_user))) AND (p_team IS NULL OR EXISTS (SELECT 1 FROM penfii.team_members t WHERE t.team_id = p_team AND t.user_id = p_user)) $$;
