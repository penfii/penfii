-- Every schema and data change after v0.5.2, as one file.

-- ===== short-lived transfer credentials for files =====

-- A client that cannot pass a file's bytes inside a tool call (a large file, or a client that does not take
-- bytes as text) is given a credential for one file and one direction, redeemed at `/v1/transfers/<secret>`.
-- Only the hash of the secret is stored; the secret itself is shown once, in the answer that issues it, and
-- is never written to a log, a receipt or an audit entry. The credential adds no permission: when it is used
-- the person's rights, the MCP grant (when one asked for it) and the file are checked again.
--
--   UPLOAD    the file is `UPLOADING`; the credential ends when the upload is finished (`used_at`).
--   DOWNLOAD  the credential may be used any number of times (a ranged download is several requests) until
--             it expires or is revoked.
--
-- A row for a deleted file is removed with it. Expired rows are deleted when a later one is issued.

CREATE TABLE penfii.file_transfers (
    id uuid NOT NULL,
    token_hash bytea NOT NULL,
    user_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    file_id uuid NOT NULL,
    kind text NOT NULL,
    grant_id uuid,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT file_transfers_pkey PRIMARY KEY (id),
    CONSTRAINT file_transfers_token_hash_key UNIQUE (token_hash),
    CONSTRAINT file_transfers_kind_chk CHECK ((kind = ANY (ARRAY['UPLOAD'::text, 'DOWNLOAD'::text]))),
    CONSTRAINT file_transfers_user_id_fkey FOREIGN KEY (user_id) REFERENCES penfii.users(id),
    CONSTRAINT file_transfers_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES penfii.workspaces(id),
    CONSTRAINT file_transfers_file_id_fkey FOREIGN KEY (file_id) REFERENCES penfii.files(id) ON DELETE CASCADE,
    CONSTRAINT file_transfers_grant_id_fkey FOREIGN KEY (grant_id) REFERENCES penfii.oauth_grants(id) ON DELETE CASCADE
);

-- Found by the file (to revoke the credentials of a file) and by expiry (to clear old rows).
CREATE INDEX file_transfers_file_id_idx ON penfii.file_transfers (file_id);
CREATE INDEX file_transfers_expires_at_idx ON penfii.file_transfers (expires_at);
