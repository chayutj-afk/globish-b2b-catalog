# Globish Sales Desk (B2B Catalog + Revenue Hub)

Read README.md first. Owner: Frame (Globish). Reply in the language Frame writes in; UI text is Thai.

- Production is used daily by Sales, accounting and collectors. Work on a branch; never push to `main` without Frame's OK.
- PEAK is the live accounting system: the app only creates Drafts there. Never run scripts or tests that write to real PEAK or the real Revenue Hub sheet without Frame's OK.

## Agent team (`.claude/agents/`)

| Change touches | Run |
|---|---|
| QT / INV / receipts, AR, customers, roles, Chat messages | `revenue-rules-reviewer` |
| PEAK API calls, webhooks, sync, sheet tabs/headers | `peak-and-sheet-guardian` |
| About to commit or push | `release-checker` (always last) |

Run the first two in parallel when both apply, fix what they flag as blocking, then run `release-checker`. Give Frame a short Thai summary of the reports.
