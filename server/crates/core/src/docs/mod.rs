//! Docs: pages in a tree, participants, templates, comments, references and attachments.
//!
//! PostgreSQL holds every fact here. `doc_pages.content_md` is written only by page creation and by Save
//! (`history.rs`), which compares `revision_no`. Versions
//! (`doc_versions`) are written only by Create Version.
//! Commands begin and commit their own transaction, write their events in it, and take a row lock
//! on the page first so that, per page, event order equals commit order (section E).

mod access;
mod attachments;
pub mod backrefs;
mod comments;
mod create;
mod delete;
mod edit;
pub mod history;
pub mod home;
pub mod live;
mod place;
mod project;
pub mod project_conflicts;
mod read;
pub mod records;
pub mod recovery;
mod references;
mod sharing;
mod templates;
pub mod ticket_source;
pub mod trash;
mod write;

use crate::visibility::DocRights;
pub use access::{any_readable, readable};
use access::{check_visibility, lock_readable, readable_rights, rights_of};
pub use attachments::attach_file;
pub use comments::{
    create_comment, delete_comment, edit_comment, edit_comment_versioned, list_comments,
};
pub(crate) use comments::{locate_comment_file, mentioned_in};
use create::clean_title;
pub use create::{NewPage, check_content_files, create, create_once};
pub use delete::{delete, trash_preview};
pub use edit::patch;
use place::manager_count;
pub use place::{MovePlan, Placement, move_page, move_to, preview_move};
use project::{
    check_project, drop_stale_doc_pins, next_position, project_mismatch, require_project_open,
    retarget_subtree, set_tree_project,
};
pub use read::{get, tree};
use read::{load_page, load_page_in, page_json, page_json_with, time};
pub use references::resolve_references;
use sharing::{active_members, clean_participants};
pub use sharing::{participants, set_access, set_participants, set_visibility};
pub use templates::{
    create_template, delete_template, get_template, list_templates, update_template,
};
pub use write::Extracted;
use write::emit_doc;
pub(crate) use write::{extracted_of, replace_references};
