# Design records

Design notes written during the 0.6 development rounds (PFI-054..095), moved here from the round-6 handoff branch so that
the code's references resolve. They record the decisions and the reasoning at the time they were written. Where a note and
the code, `docs/api.md`, `docs/automation.md` or `docs/markdown/CONTRACT.md` disagree, those are current and the note is
history; later decisions are in `docs/markdown/DECISIONS.md`.

Migration numbers: the notes name the round-6 working files `0009_pfi6_tickets`, `0010_pfi6_workflow`,
`0011_pfi6_automation` and `0012_pfi6_knowledge`. None of them exists: all four shipped as sections of
`database/migrations/0008_after_v0_5_4.sql`, which holds every schema change after v0.5.4.

| Note | Tickets |
|---|---|
| [responsive-contract.md](responsive-contract.md) | PFI-087..094 (layout vocabulary, breakpoints, panels) |
| [doc-home.md](doc-home.md) | PFI-075..081 (Doc home, activity, retention) |
| [doc-backrefs.md](doc-backrefs.md) | PFI-095 (what counts as a back-reference) |
| [ticket-transfer.md](ticket-transfer.md) | PFI-054..059 (Copy, Move, Mirror) |
| [ticket-stakeholders.md](ticket-stakeholders.md) | PFI-084 (stakeholder fields) |
| [workflow.md](workflow.md) | PFI-060, 062..065 (workflow editor, transition rules) |
| [automation.md](automation.md) | PFI-061, 066..073 (design; the definition reference is `docs/automation.md`) |
