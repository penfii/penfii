use clap::{Parser, Subcommand};
mod accounts;
mod database;
mod doctor;
mod erasure;
mod events;
mod files_verify;
mod password;
mod search;
mod storage_report;
use database::{print_markdown_report, run_db_provision, run_migrate};
use erasure::{DRY_RUN_NOTE, run_erasures_apply, run_scrub_erased};
use events::{events_dead, events_retry};
use password::PasswordArgs;
use penfii_core::{connect, require_current_schema};
use search::{search_reindex, search_status, search_verify};
use sqlx::PgPool;

#[derive(Parser)]
#[command(name = "admin-cli")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Print a new VAPID key pair for Web Push (PENFII_VAPID_PRIVATE_KEY and the public key). Needs no database.
    VapidKeys,
    /// Create or update the database roles: the schema owner (the migration credential) and the runtime
    /// role core-api connects as, with their privileges and the runtime role's timeouts. Needs a
    /// privileged credential in PENFII_PROVISION_DATABASE_URL (normally the PostgreSQL superuser) and
    /// does not touch an owner role that already exists. Passwords come from PENFII_DB_OWNER_PASSWORD
    /// and PENFII_DB_RUNTIME_PASSWORD, never from the command line. Safe to run again; run it again
    /// after restoring a dump (roles are not part of a database dump).
    DbProvision {
        /// The role that owns the schema and runs migrations. An existing role is left as it is.
        #[arg(long, default_value = "penfii_owner")]
        owner_role: String,
        /// The role core-api and this tool connect as.
        #[arg(long, default_value = "penfii_app")]
        runtime_role: String,
    },
    /// Apply the schema migrations of this build, with the owner's credential in
    /// PENFII_MIGRATION_DATABASE_URL (core-api and the other commands never migrate).
    Migrate,
    /// Convert the bodies that are still stored as JSON to Markdown (the data step of the Markdown release;
    /// `migrate` runs it itself). Batched and safe to repeat; a body that
    /// cannot be converted is listed and the command exits with an error.
    ConvertMarkdown {
        #[arg(long, default_value_t = 500)]
        batch: usize,
    },
    /// Create the first user and an owned workspace. Refuses when any user exists.
    Bootstrap {
        #[arg(long)]
        email: String,
        #[command(flatten)]
        password: PasswordArgs,
        #[arg(long)]
        display_name: String,
        #[arg(long)]
        workspace_name: String,
        #[arg(long)]
        time_zone: String,
    },
    /// Create a new account and add it to an existing workspace (find the id with workspace-list).
    /// An e-mail that already has an account is refused; add that account with workspace-add-member.
    CreateUser {
        #[arg(long)]
        email: String,
        #[command(flatten)]
        password: PasswordArgs,
        #[arg(long)]
        display_name: String,
        /// Id of the workspace the account joins.
        #[arg(long)]
        workspace: uuid::Uuid,
        /// OWNER, ADMIN or MEMBER.
        #[arg(long, default_value = "MEMBER")]
        role: String,
    },
    /// Add an existing account to a workspace. A removed member comes back with this role; a member
    /// who is already in is reported and left as is (change the role with workspace-set-role); a
    /// disabled account has to be enabled first.
    WorkspaceAddMember {
        #[arg(long)]
        email: String,
        /// Id of the workspace the account joins.
        #[arg(long)]
        workspace: uuid::Uuid,
        /// OWNER, ADMIN or MEMBER.
        #[arg(long, default_value = "MEMBER")]
        role: String,
    },
    /// Change the role of an active member. The last owner of a workspace cannot be changed to
    /// anything else. For when no owner can do it in the web app.
    WorkspaceSetRole {
        #[arg(long)]
        email: String,
        /// Id of the workspace.
        #[arg(long)]
        workspace: uuid::Uuid,
        /// OWNER, ADMIN or MEMBER.
        #[arg(long)]
        role: String,
    },
    /// List the workspaces with their ids, active member counts and owners.
    WorkspaceList,
    /// Show how an account can sign in (password, linked providers). Recovery for a lost provider.
    UserIdentities {
        #[arg(long)]
        email: String,
    },
    /// Set or replace an account's password and end all of its sessions and connected apps (OAuth/MCP
    /// grants). Writes an audit entry.
    UserSetPassword {
        #[arg(long)]
        email: String,
        #[command(flatten)]
        password: PasswordArgs,
    },
    /// Change the e-mail address of an account when the person cannot do it themselves (the server
    /// sends no e-mail, so the self-service change is off). This is not a proof that the new address
    /// belongs to the person: the account signs in with it, but it counts as unverified (no password
    /// reset is mailed to it) until it is confirmed from the account's page on a server that sends
    /// e-mail. Pending e-mail changes and reset links are closed. Sessions and connected apps stay.
    /// Writes an audit entry. An account that signs in through an external provider keeps that link.
    UserSetEmail {
        #[arg(long)]
        email: String,
        #[arg(long)]
        new_email: String,
    },
    /// Recovery for a person locked out of two-step verification (lost authenticator and recovery
    /// codes): turns it off for the account and ends all its web sessions and connected apps (OAuth/MCP
    /// grants). The person signs in with the password (or provider) and sets it up again. Needs no
    /// secret of the account; writes an audit entry. Prefer asking the person for a recovery code first.
    UserMfaReset {
        #[arg(long)]
        email: String,
    },
    /// Disable an account: ends all its sessions and OAuth grants and blocks sign-in. For when no
    /// workspace owner can do it. Logged in the audit log of each of its workspaces. Prints the
    /// projects it leaves without an admin; it is never refused for that.
    UserDisable {
        #[arg(long)]
        email: String,
    },
    /// Enable a disabled account again (workspace membership is unchanged).
    UserEnable {
        #[arg(long)]
        email: String,
    },
    /// The list of what has been erased for good, to keep apart from the backups and to apply again after
    /// restoring one.
    #[command(subcommand)]
    Erasures(Erasures),
    /// Find the copies of erased content that earlier releases left behind, and remove them with --apply.
    /// Without it nothing is changed and only counts are shown. Uses PENFII_MIGRATION_DATABASE_URL.
    ScrubErased {
        /// Make the changes. Back up first, and look at the counts of a run without it.
        #[arg(long)]
        apply: bool,
        /// Print the counts as one JSON object.
        #[arg(long)]
        json: bool,
    },
    /// End the web sessions of every account, and with them their Web Push subscriptions: everybody signs in
    /// again. For after a restore. Connected apps, passwords and members are not touched. Without --apply
    /// nothing is changed.
    EndSessions {
        /// Make the changes.
        #[arg(long)]
        apply: bool,
    },
    /// Move every change number and every revision on by a random step, so that none from before the restore is given
    /// again: whoever still holds one reads again, and an old edit is a conflict. For after a restore, also of a disk
    /// or volume, with core-api stopped. Safe to repeat. Without --apply nothing is changed.
    AfterRestore {
        /// Make the changes.
        #[arg(long)]
        apply: bool,
    },
    /// Tell `doctor` about a backup that something other than scripts/backup-run.sh made. Keeps only the result,
    /// whether it was verified and what became of the off-site copy. Keep the list of erasures too
    /// (`erasures export`).
    #[command(group(clap::ArgGroup::new("result").required(true).args(["ok", "failed"])))]
    BackupRecord {
        /// The backup finished.
        #[arg(long)]
        ok: bool,
        /// The backup did not finish. The time of the last success is kept.
        #[arg(long)]
        failed: bool,
        /// The finished backup was read back and checked. Without it `doctor` warns.
        #[arg(long, conflicts_with = "failed")]
        verified: bool,
        /// The copy kept elsewhere.
        #[arg(long, value_enum, default_value_t = OffsiteCopy::None)]
        offsite: OffsiteCopy,
    },
    /// Count the automation runs that ended as succeeded or partly succeeded without all of their steps, which
    /// releases up to 0.7.2 could leave after an interruption. Only runs still kept (365 days by default) can be
    /// counted. Reads only; nothing is run again.
    AutomationMissingSteps,
    /// Show the search index state per kind and any failed event deliveries.
    SearchStatus,
    /// Check the database, schema, services, disk, mail, scheduled work and settings, and say what to do
    /// about what is wrong. Reads only; works while PostgreSQL or core-api is down. Exit status: 0 nothing to
    /// do, 3 warnings, 4 failures, 1 the command could not run.
    Doctor {
        /// Print one JSON object with every value.
        #[arg(long)]
        json: bool,
        /// How long each check may take.
        #[arg(long, default_value_t = 10, value_parser = clap::value_parser!(u64).range(1..=600))]
        timeout_seconds: u64,
    },
    /// Show how much the database (with its largest tables) and the files of each Workspace take. Reads only.
    StorageReport {
        /// Print one JSON object.
        #[arg(long)]
        json: bool,
    },
    /// Compare the object store with PostgreSQL: missing or wrong-sized files and profile photos, and objects
    /// that nothing needs. Reports only; nothing is deleted. Exit status: 0 they agree, 3 only objects that
    /// nothing needs, 4 missing or wrong-sized, 1 the comparison did not finish.
    FilesVerify {
        /// An object without a row is judged only when it is older than this; an upload in progress has none yet.
        #[arg(long, default_value_t = 24, value_parser = clap::value_parser!(u64).range(1..=87600))]
        grace_hours: u64,
        /// Print the counts as one JSON object.
        #[arg(long)]
        json: bool,
        /// Write one line per finding (class, key, bytes, last change; tab separated) to this file, readable by its
        /// owner only, or to standard output with `-`. Keys hold ids, never file names.
        #[arg(long, value_name = "FILE")]
        list: Option<String>,
    },
    /// List deliveries that failed too often and were given up on (Inbox, Watch, search).
    EventsDead,
    /// Give dead deliveries new attempts. Name a consumer, an event, or pass --all.
    EventsRetry {
        #[arg(long)]
        consumer: Option<String>,
        #[arg(long)]
        event: Option<uuid::Uuid>,
        #[arg(long)]
        all: bool,
    },
    /// Compare the search index with PostgreSQL document by document, which finds what the count comparison cannot:
    /// a missing document made up for by a left-over one, and old content. Prints ids and counts, never content.
    /// Reads about as much as a reindex. Exit status: 0 they agree, 3 they differ, 1 the comparison did not finish.
    SearchVerify {
        #[arg(long)]
        kind: Option<String>,
        /// Index the differing documents again from PostgreSQL, or remove them.
        #[arg(long)]
        repair: bool,
    },
    /// Build the search index again from PostgreSQL (all kinds, or one with --kind).
    SearchReindex {
        #[arg(long)]
        kind: Option<String>,
    },
}

#[derive(Clone, Copy, clap::ValueEnum)]
enum OffsiteCopy {
    Ok,
    Failed,
    None,
}

#[derive(Subcommand)]
enum Erasures {
    /// Print what has been erased for good as JSON Lines: kind, id, Workspace id and time, nothing else.
    Export,
    /// Erase again, in a database restored from a backup, what a list from `export` names and the database
    /// still has. Without --apply nothing is changed. Run it before the service is opened. Uses
    /// PENFII_MIGRATION_DATABASE_URL.
    Apply {
        /// The list; several lists may be put into one file.
        file: std::path::PathBuf,
        /// Make the changes.
        #[arg(long)]
        apply: bool,
        /// Print the counts as one JSON object.
        #[arg(long)]
        json: bool,
    },
}

/// Prints the message to stderr and exits with status 1.
fn fail(message: impl std::fmt::Display) -> ! {
    eprintln!("{message}");
    std::process::exit(1);
}

/// Every command but `migrate` and `db-provision` works on the database named by `DATABASE_URL` (the
/// runtime role), which must already be migrated to this build: only `migrate` changes the schema.
async fn open_database() -> PgPool {
    let database_url =
        std::env::var("DATABASE_URL").unwrap_or_else(|_| fail("DATABASE_URL is required"));
    let pool = connect(&database_url)
        .await
        .unwrap_or_else(|error| fail(format!("database: {error}")));
    require_current_schema(&pool)
        .await
        .unwrap_or_else(|error| fail(format!("schema: {error}")));
    pool
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    if matches!(cli.command, Command::VapidKeys) {
        let (private, public) = penfii_core::push::VapidConfig::generate();
        println!("PENFII_VAPID_PRIVATE_KEY={private}");
        println!("# public key (the server reports it to browsers): {public}");
        return;
    }
    // Opens its own connections: a database that is down or behind is what it reports, not why it stops.
    if let Command::Doctor {
        json,
        timeout_seconds,
    } = cli.command
    {
        doctor::run(json, std::time::Duration::from_secs(timeout_seconds)).await;
    }
    // These work with their own credentials, not with `DATABASE_URL`.
    let command = match cli.command {
        Command::Migrate => {
            run_migrate().await;
            return;
        }
        Command::DbProvision {
            owner_role,
            runtime_role,
        } => {
            run_db_provision(owner_role, runtime_role).await;
            return;
        }
        Command::ScrubErased { apply, json } => {
            run_scrub_erased(apply, json).await;
            return;
        }
        Command::Erasures(Erasures::Apply { file, apply, json }) => {
            run_erasures_apply(file, apply, json).await;
            return;
        }
        other => other,
    };
    // The password is read before the database is opened, so a bad or missing input never reaches it.
    let password = match &command {
        Command::Bootstrap { password, .. }
        | Command::CreateUser { password, .. }
        | Command::UserSetPassword { password, .. } => {
            Some(password::resolve(password).unwrap_or_else(|error| fail(error)))
        }
        _ => None,
    };
    let pool = open_database().await;
    match command {
        Command::VapidKeys
        | Command::Doctor { .. }
        | Command::Migrate
        | Command::DbProvision { .. }
        | Command::ScrubErased { .. }
        | Command::Erasures(Erasures::Apply { .. }) => {
            unreachable!("handled before the database is opened")
        }
        Command::EndSessions { apply } => accounts::end_sessions(&pool, apply).await,
        Command::AfterRestore { apply } => database::after_restore(&pool, apply).await,
        Command::AutomationMissingSteps => {
            match penfii_core::automation::history::count_runs_missing_steps(&pool).await {
                Ok(count) => println!("finished automation runs with missing steps: {count}"),
                Err(error) => fail(format!("automation-missing-steps: {error:?}")),
            }
        }
        Command::StorageReport { json } => {
            if let Err(error) = storage_report::run(&pool, json).await {
                fail(format!("storage-report: {error:?}"));
            }
        }
        Command::FilesVerify {
            grace_hours,
            json,
            list,
        } => {
            let store = penfii_core::files::ObjectStore::from_env()
                .unwrap_or_else(|error| fail(format!("files-verify: {error}")))
                .unwrap_or_else(|| fail("files-verify: object storage is not configured"));
            let code = files_verify::run(&pool, &store, grace_hours, json, list.as_deref())
                .await
                .unwrap_or_else(|error| fail(format!("files-verify: {error}")));
            std::process::exit(code);
        }
        Command::ConvertMarkdown { batch } => {
            let report = penfii_core::markdown_migration::run(
                &pool,
                &penfii_core::markdown_migration::Legacy,
                batch,
            )
            .await
            .unwrap_or_else(|error| fail(format!("convert-markdown: {error}")));
            print_markdown_report(&report);
            if !report.is_clean() {
                std::process::exit(1);
            }
        }
        Command::Bootstrap {
            email,
            display_name,
            workspace_name,
            time_zone,
            ..
        } => {
            accounts::bootstrap(
                &pool,
                email,
                display_name,
                workspace_name,
                time_zone,
                password,
            )
            .await
        }
        Command::CreateUser {
            email,
            display_name,
            workspace,
            role,
            ..
        } => accounts::create_user(&pool, email, display_name, workspace, role, password).await,
        Command::WorkspaceAddMember {
            email,
            workspace,
            role,
        } => accounts::workspace_add_member(&pool, email, workspace, role).await,
        Command::WorkspaceSetRole {
            email,
            workspace,
            role,
        } => accounts::workspace_set_role(&pool, email, workspace, role).await,
        Command::WorkspaceList => accounts::workspace_list(&pool).await,
        Command::UserIdentities { email } => accounts::user_identities(&pool, email).await,
        Command::UserSetPassword { email, .. } => {
            accounts::user_set_password(&pool, email, password).await
        }
        Command::UserMfaReset { email } => accounts::user_mfa_reset(&pool, email).await,
        Command::UserSetEmail { email, new_email } => {
            accounts::user_set_email(&pool, email, new_email).await
        }
        Command::UserDisable { email } => accounts::user_disable(&pool, email).await,
        Command::UserEnable { email } => accounts::user_enable(&pool, email).await,
        Command::BackupRecord {
            ok,
            failed: _,
            verified,
            offsite,
        } => {
            use penfii_core::doctor::{Offsite, record_backup};
            let offsite = match offsite {
                OffsiteCopy::Ok => Offsite::Ok,
                OffsiteCopy::Failed => Offsite::Failed,
                OffsiteCopy::None => Offsite::Off,
            };
            record_backup(&pool, ok, verified, offsite)
                .await
                .unwrap_or_else(|error| fail(format!("backup-record: {error}")));
            println!("backup-record: recorded");
        }
        Command::SearchStatus => search_status(&pool).await,
        Command::SearchReindex { kind } => search_reindex(&pool, kind).await,
        Command::SearchVerify { kind, repair } => {
            let code = search_verify(&pool, kind, repair).await;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Command::Erasures(Erasures::Export) => {
            let list = penfii_core::erasure::operator::export(&pool)
                .await
                .unwrap_or_else(|error| fail(format!("erasures export: {}", explain(&error))));
            print!("{list}");
        }
        Command::EventsDead => events_dead(&pool).await,
        Command::EventsRetry {
            consumer,
            event,
            all,
        } => events_retry(&pool, consumer, event, all).await,
    }
}

/// An error in the operator's words.
fn explain(error: &penfii_core::CoreError) -> String {
    use penfii_core::CoreError;
    match error {
        CoreError::NotFound => {
            "not found (check the workspace id with workspace-list; the account must still be a member)".into()
        }
        CoreError::Validation(message) => message.clone(),
        CoreError::Conflict { code, message, .. } => match *code {
            "account_exists" => {
                "an account with this e-mail already exists; add it with workspace-add-member"
                    .into()
            }
            "account_disabled" => message.clone(),
            "last_owner" => {
                "the workspace would be left without an owner; make someone else an owner first"
                    .into()
            }
            _ => message.clone(),
        },
        CoreError::Rule { message, .. } => message.clone(),
        other => format!("{other:?}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<Cli, clap::Error> {
        let mut all = vec!["admin-cli"];
        all.extend_from_slice(args);
        Cli::try_parse_from(all)
    }

    const WS: &str = "00000000-0000-0000-0000-000000000001";

    #[test]
    fn create_user_names_an_existing_workspace_and_defaults_to_member() {
        let cli = parse(&[
            "create-user",
            "--email",
            "a@b.c",
            "--password",
            "x",
            "--display-name",
            "A",
            "--workspace",
            WS,
        ])
        .unwrap();
        match cli.command {
            Command::CreateUser {
                role, workspace, ..
            } => {
                assert_eq!(role, "MEMBER");
                assert_eq!(workspace.to_string(), WS);
            }
            _ => panic!("not create-user"),
        }
        // The workspace is required, and the options that made a workspace are gone.
        assert!(
            parse(&[
                "create-user",
                "--email",
                "a@b.c",
                "--password",
                "x",
                "--display-name",
                "A"
            ])
            .is_err()
        );
        assert!(
            parse(&[
                "create-user",
                "--email",
                "a@b.c",
                "--password",
                "x",
                "--display-name",
                "A",
                "--workspace",
                WS,
                "--workspace-name",
                "W",
            ])
            .is_err()
        );
        assert!(
            parse(&[
                "create-user",
                "--email",
                "a@b.c",
                "--password",
                "x",
                "--display-name",
                "A",
                "--workspace",
                WS,
                "--time-zone",
                "Asia/Seoul",
            ])
            .is_err()
        );
        assert!(
            parse(&[
                "create-user",
                "--email",
                "a@b.c",
                "--password",
                "x",
                "--display-name",
                "A",
                "--workspace",
                "not-an-id",
            ])
            .is_err()
        );
    }

    #[test]
    fn bootstrap_still_makes_the_first_workspace() {
        assert!(
            parse(&[
                "bootstrap",
                "--email",
                "a@b.c",
                "--password",
                "x",
                "--display-name",
                "A",
                "--workspace-name",
                "W",
                "--time-zone",
                "Asia/Seoul",
            ])
            .is_ok()
        );
    }

    #[test]
    fn the_workspace_commands_take_an_id_and_a_role() {
        let add = parse(&[
            "workspace-add-member",
            "--email",
            "a@b.c",
            "--workspace",
            WS,
            "--role",
            "ADMIN",
        ])
        .unwrap();
        assert!(
            matches!(add.command, Command::WorkspaceAddMember { ref role, .. } if role == "ADMIN")
        );
        let add = parse(&[
            "workspace-add-member",
            "--email",
            "a@b.c",
            "--workspace",
            WS,
        ])
        .unwrap();
        assert!(
            matches!(add.command, Command::WorkspaceAddMember { ref role, .. } if role == "MEMBER")
        );
        assert!(parse(&["workspace-add-member", "--email", "a@b.c"]).is_err());
        // Changing a role never guesses one.
        assert!(parse(&["workspace-set-role", "--email", "a@b.c", "--workspace", WS]).is_err());
        assert!(
            parse(&[
                "workspace-set-role",
                "--email",
                "a@b.c",
                "--workspace",
                WS,
                "--role",
                "OWNER"
            ])
            .is_ok()
        );
        assert!(parse(&["workspace-list"]).is_ok());
    }

    #[test]
    fn the_password_comes_from_the_flag_or_standard_input_but_never_both() {
        for command in [
            vec![
                "bootstrap",
                "--email",
                "a@b.c",
                "--display-name",
                "A",
                "--workspace-name",
                "W",
                "--time-zone",
                "UTC",
            ],
            vec![
                "create-user",
                "--email",
                "a@b.c",
                "--display-name",
                "A",
                "--workspace",
                WS,
            ],
            vec!["user-set-password", "--email", "a@b.c"],
        ] {
            let with = |extra: &[&str]| {
                let mut all = command.clone();
                all.extend_from_slice(extra);
                parse(&all)
            };
            assert!(with(&["--password-stdin"]).is_ok(), "{command:?}");
            assert!(with(&["--password", "x"]).is_ok(), "{command:?}");
            // Without either, the password is asked for at run time (prompt), not by clap.
            assert!(with(&[]).is_ok(), "{command:?}");
            assert!(
                with(&["--password", "x", "--password-stdin"]).is_err(),
                "{command:?}"
            );
        }
    }

    #[test]
    fn backup_record_takes_one_result_and_verifies_only_a_finished_backup() {
        for bad in [
            &["backup-record"][..],
            &["backup-record", "--ok", "--failed"],
            &["backup-record", "--failed", "--verified"],
            &["backup-record", "--ok", "--offsite", "later"],
        ] {
            assert!(parse(bad).is_err(), "{bad:?}");
        }
        assert!(parse(&["backup-record", "--ok", "--verified", "--offsite", "none"]).is_ok());
        assert!(parse(&["backup-record", "--failed"]).is_ok());
    }
}
