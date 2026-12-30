//! Chat-slice domain. HTTP types stay in `penfii-http-api`.
//!
//! Domain modules: identity, organization, access, conversation, platform.
//! A command function begins and commits its own transaction. Module operations
//! borrowed by that command must not begin or commit another transaction.

#![forbid(unsafe_code)]

pub mod collation;
pub mod erasure;
mod error;
pub mod invite_link;
pub mod legacy_markdown;
pub mod lifecycle;
mod limits;
pub mod locks;
pub mod mail;
pub mod markdown_migration;
pub mod mdbody;
pub mod mdderive;
pub mod mdfiles;
pub mod metrics;
mod migrate;
pub mod provision;
pub mod restricted;
pub mod short_text_migration;

pub mod doctor;

pub mod access;
pub mod accounts;
pub mod admin;
pub mod after_restore;
pub mod audit;
pub mod automation;
pub mod calendar;
pub mod config;
pub mod consumers;
pub mod conversation;
mod db;
pub mod directory;
pub mod docs;
pub mod drafts;
pub mod events;
pub mod fairness;
pub mod files;
pub mod health;
pub mod identity;
pub mod inbox;
pub mod invitations;
pub mod knowledge;
pub mod membership;
mod message_view;
pub mod net;
pub mod notify;
pub mod oauth;
pub mod organization;
pub mod origin;
mod paging;
pub mod personal;
pub mod planning;
pub mod platform;
pub mod preferences;
pub mod project_access;
mod project_role;
pub mod project_schedule;
pub mod push;
pub mod recent;
pub mod reference_candidates;
pub mod references;
pub mod reminders;
pub mod reports;
pub mod retention;
pub mod scope;
pub mod search;
pub mod space_lifecycle;
pub mod space_purge;
pub mod team_live;
pub mod teams;
pub mod text_edit;
pub mod transfers;
pub mod visibility;
pub mod watch;
pub mod webhook_text;
pub mod webhooks;
pub mod work;

pub use error::CoreError;
pub use limits::{Bucket, Limits, LongSession, MCP_SMALL_FILE_DEFAULT_BYTES, ThrottleLimits};
pub use migrate::{
    MigrationRun, apply_migrations, apply_migrations_through, connect, latest_migration,
    migration_url_from_env, pool_options, protect_history, require_current_schema, run_migrator,
};
pub use platform::ChangeNotice;

#[derive(Debug)]
pub struct Outcome<T> {
    pub http_status: u16,
    pub value: T,
    pub changes: Vec<ChangeNotice>,
}

#[cfg(test)]
mod test_tls;
