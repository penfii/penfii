//! Integration tests: the whole router and the core against PostgreSQL (`DATABASE_URL`, a
//! throwaway server; each test gets a database of its own, see `common`) and, for search, OpenSearch
//! with the Korean analyzer (`PENFII_TEST_OPENSEARCH_URL`). `make integration` starts both.

// A test that reads a column wrong should panic: `Row::get` is only barred from the server's code (clippy.toml).
#![allow(clippy::disallowed_methods)]

mod common;

mod access_version;
mod admin;
mod api;
mod auth_audit;
mod avatar;
mod capabilities;
mod channel_admin;
mod channel_lifecycle;
mod channel_manager;
mod channel_members;
mod db_errors;
mod doc_ticket_source;
mod email_change;
mod external_login;
mod favorites;
mod file_upload_race;
mod invitations;
mod login_concurrency;
mod login_policy;
mod long_sessions;
mod mcp_admin;
mod mcp_arguments;
mod mcp_audit_coverage;
mod mcp_automation;
mod mcp_catalog_size;
mod mcp_content;
mod mcp_conversation;
mod mcp_diag;
mod mcp_discovery;
mod mcp_doc;
mod mcp_doc_markdown;
mod mcp_doc_restore;
mod mcp_doc_text_edit;
mod mcp_doc_views;
mod mcp_e2e;
mod mcp_file;
mod mcp_mirror;
mod mcp_oauth;
mod mcp_org;
mod mcp_parity;
mod mcp_parity_admin;
mod mcp_parity_behaviour;
mod mcp_parity_core;
mod mcp_parity_docs;
mod mcp_parity_personal;
mod mcp_parity_probes;
mod mcp_personal;
mod mcp_plan;
mod mcp_project;
mod mcp_provenance;
mod mcp_resources;
mod mcp_response_size;
mod mcp_retry;
mod mcp_risk;
mod mcp_search;
mod mcp_support;
mod mcp_ticket_copy;
mod mcp_ticket_move;
mod mcp_tickets;
mod mcp_transfer;
mod mcp_transitions;
mod member_removal;
mod membership;
mod mfa;
mod migrations;
mod nul_character;
mod password_reset;
mod project_admin;
mod project_participation;
mod resource_limits;
mod roles;
mod session_sockets;
mod sessions;
mod short_text_markdown;
mod space_lifecycle;
mod team_promotion;
mod ticket_files;
mod upgrade_rejoin;
mod webhooks;
