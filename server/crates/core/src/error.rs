use serde_json::{Map, Value};

#[derive(Debug)]
pub enum CoreError {
    NotFound,
    Unauthenticated,
    Validation(String),
    Forbidden(String),
    Conflict {
        code: &'static str,
        message: String,
        extra: Map<String, Value>,
    },
    /// A rule of the domain was broken (HTTP 422): the request was understood and is not allowed
    /// by the data as it is, which is not a version conflict.
    Rule {
        code: &'static str,
        message: String,
        /// Typed details for a caller that cannot read a screen (HTTP body fields, MCP message).
        extra: Map<String, Value>,
    },
    /// The person is known and may see the object but this action is not allowed for them or for
    /// this path (HTTP 403 with its own `code`, for example a workflow transition that is not
    /// allowed). `extra` carries typed details.
    Denied {
        code: &'static str,
        message: String,
        extra: Map<String, Value>,
    },
    /// The action needs a recent proof of identity (HTTP 403 `reauth_required`); `methods` lists
    /// what this account can use to give it.
    ReauthRequired {
        methods: Vec<String>,
    },
    /// The password was right and the account has two-step verification on: the sign-in needs a code
    /// (HTTP 401 `mfa_required`).
    MfaRequired,
    /// A signed-in action that asks for a code (turning two-step verification on or off, new recovery
    /// codes) was given a wrong one (HTTP 401 `mfa_code_invalid`). Unlike `Unauthenticated`, the
    /// session is still valid. Never used by sign-in, which answers every wrong secret alike.
    MfaCodeInvalid,
    /// Too many failed attempts (HTTP 429).
    RateLimited {
        retry_after_seconds: i64,
    },
    /// The database could not be used for this request right now, for a reason that is about its
    /// availability or about contention, not about the request or the code: a lock that was not
    /// granted in time, a deadlock, a serialization failure, no connection to be had, a connection
    /// that went away. HTTP 503 `db_unavailable`. The text is a fixed, driver-free name of the
    /// cause (for the log); nothing the database said reaches a client.
    DbUnavailable(&'static str),
    /// The object storage could not be reached or did not answer in time while a file the person
    /// may read was being fetched (HTTP 503 `storage_unavailable`). The text is the cause for the
    /// log; no client sees it.
    StorageUnavailable(String),
    /// The object store or the database has no space left (HTTP 507 `storage_full`). Trying again does not help until
    /// somebody makes room. The text is the cause for the log; no client sees it.
    StorageFull(String),
    /// The database has no space left: answered as `StorageFull` is, and remembered for `doctor`.
    DatabaseFull(String),
    Internal(String),
}

impl CoreError {
    /// PFI-239: `read` is what the caller had seen of a value, `stored` what it is now and `wanted` what the write
    /// would make it. Refused only when somebody else changed it to something other than what is asked for, so a
    /// request that is sent again after its answer was lost succeeds. `None` compares nothing.
    pub(crate) fn unless_read<T: PartialEq>(
        read: Option<T>,
        stored: &T,
        wanted: &T,
    ) -> Result<(), Self> {
        match read {
            Some(read) if read != *stored && wanted != stored => Err(Self::conflict(
                "version_conflict",
                "someone else changed this first; read it again",
            )),
            _ => Ok(()),
        }
    }

    pub fn validation(message: impl Into<String>) -> Self {
        Self::Validation(message.into())
    }

    pub fn rule(code: &'static str, message: impl Into<String>) -> Self {
        Self::rule_extra(code, message, Map::new())
    }

    pub fn rule_extra(
        code: &'static str,
        message: impl Into<String>,
        extra: Map<String, Value>,
    ) -> Self {
        Self::Rule {
            code,
            message: message.into(),
            extra,
        }
    }

    pub fn denied_extra(
        code: &'static str,
        message: impl Into<String>,
        extra: Map<String, Value>,
    ) -> Self {
        Self::Denied {
            code,
            message: message.into(),
            extra,
        }
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::Forbidden(message.into())
    }

    pub fn conflict(code: &'static str, message: impl Into<String>) -> Self {
        Self::conflict_extra(code, message, Map::new())
    }

    /// The caller's change was made from an older state: a conflict that names the number to read again, under `key`
    /// (`currentVersion` or `currentRevision`).
    pub fn stale(
        code: &'static str,
        message: impl Into<String>,
        key: &str,
        current: impl Into<i64>,
    ) -> Self {
        let mut extra = Map::new();
        extra.insert(key.into(), Value::from(current.into()));
        Self::conflict_extra(code, message, extra)
    }

    pub fn conflict_extra(
        code: &'static str,
        message: impl Into<String>,
        extra: Map<String, Value>,
    ) -> Self {
        Self::Conflict {
            code,
            message: message.into(),
            extra,
        }
    }
}

/// What a database error means for the request, by its SQLSTATE (PostgreSQL errcodes appendix), not by
/// its text.
///
/// - `Unavailable`: availability or contention: `55P03` lock_not_available (`lock_timeout`), `40P01`
///   deadlock_detected, `40001` serialization_failure, `25P03`/`25P04` (the session was ended by
///   `idle_in_transaction_session_timeout`/`transaction_timeout`), `53300` too_many_connections,
///   `57P01` admin_shutdown, `57P03` cannot_connect_now, class `08` connection exceptions, and from
///   the pool: no connection within the acquire timeout, a closed pool, a lost connection.
/// - `UnstorableText`: `22021` character_not_in_repertoire, which is what a NUL character in a text value
///   raises (`invalid byte sequence for encoding "UTF8": 0x00`), and `22P05` untranslatable_character, the same
///   character inside a `jsonb` value (`unsupported Unicode escape sequence`). It is what the person typed, so it is a
///   validation failure on HTTP and MCP alike, whichever column the value was bound to.
/// - `Other`: everything else, among it `57014` query_canceled (the statement was cancelled: a
///   `statement_timeout` or a person; whether the query was merely slow or contended cannot be told
///   from the code, so it stays an internal error and is not an "unavailable" database), unique,
///   foreign key and check violations (the calling code decides what those mean), and syntax or
///   schema errors (our bug).
/// - `ProjectNotWritable`: `PA409` (archived) or `PA410` (in the trash), raised by the write guard of a Project.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum DbErrorClass {
    Unavailable(&'static str),
    UnstorableText,
    /// `PA409` / `PA410`: the write guard of an archived or trashed Project (migration 0009,
    /// `penfii.require_project_writable`). The one place that says a Project takes no writes; every writer meets it.
    ProjectNotWritable(&'static str),
    /// `53100` disk_full.
    Full,
    Other,
}

pub(crate) fn classify(error: &sqlx::Error) -> DbErrorClass {
    use DbErrorClass::{Full, Other, ProjectNotWritable, Unavailable, UnstorableText};
    match error {
        sqlx::Error::PoolTimedOut => Unavailable("pool_timeout"),
        sqlx::Error::PoolClosed => Unavailable("pool_closed"),
        sqlx::Error::WorkerCrashed | sqlx::Error::Io(_) => Unavailable("connection_lost"),
        sqlx::Error::Database(db) => match db.code().as_deref() {
            Some("55P03") => Unavailable("lock_not_available"),
            Some("40P01") => Unavailable("deadlock_detected"),
            Some("53100") => Full,
            Some("40001") => Unavailable("serialization_failure"),
            Some("25P03" | "25P04") => Unavailable("session_timeout"),
            Some("53300") => Unavailable("too_many_connections"),
            Some("57P01") => Unavailable("admin_shutdown"),
            Some("57P03") => Unavailable("cannot_connect_now"),
            Some("22021" | "22P05") => UnstorableText,
            Some("PA409") => ProjectNotWritable("project_archived"),
            Some("PA410") => ProjectNotWritable("project_trashed"),
            Some(code) if code.starts_with("08") => Unavailable("connection_exception"),
            _ => Other,
        },
        _ => Other,
    }
}

impl CoreError {
    /// The refusal of a write to a Project that is archived (`project_archived`) or in the trash (`project_trashed`): the
    /// one wording of it, for the database guard and for the paths that refuse before they reach it.
    pub fn project_not_writable(code: &'static str) -> Self {
        match code {
            "project_trashed" => {
                Self::conflict(code, "the Project is in the trash and takes no changes")
            }
            _ => Self::conflict(code, "the Project is archived and takes no changes"),
        }
    }
}

impl From<sqlx::Error> for CoreError {
    fn from(error: sqlx::Error) -> Self {
        crate::metrics::count_database_error(&error);
        match classify(&error) {
            DbErrorClass::Unavailable(cause) => Self::DbUnavailable(cause),
            // A NUL or another character PostgreSQL cannot store in text: the person's input, not a
            // fault. The message names no column and quotes nothing the database said.
            DbErrorClass::UnstorableText => {
                Self::Validation("text contains a character that cannot be stored".into())
            }
            DbErrorClass::ProjectNotWritable(code) => Self::project_not_writable(code),
            DbErrorClass::Full => Self::DatabaseFull(error.to_string()),
            DbErrorClass::Other => Self::Internal(error.to_string()),
        }
    }
}
