//! Automation: rules a workspace admin writes without code, run by the server as the logical actor
//! "Penfii Automation". The design is in `pfi6-coord/design/automation.md`; the product rules are on the
//! tickets PFI-066 .. 073.

pub mod actions;
pub mod audience;
pub mod consumer;
pub mod definition;
pub mod eval;
pub mod history;
pub mod hooks;
pub mod manual;
pub mod notify;
pub mod retention;
pub mod rules;
pub mod runner;
pub mod schedule;
pub mod templates;
pub mod text;
pub mod texts;
pub mod views;
