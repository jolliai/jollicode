# Project trust

TypeScript asks whether a project may run its own code. The TUI has a dialog, a marker for a restricted project and
`/trust`. `run` and ACP print a notice for a restricted project, and ACP reopens a project that was approved
elsewhere before the next prompt. `mcp add` keeps the approval of a trusted project, or says that the server starts
once the project is approved.

Rust `opencode-native trust` and `serve --trust-fingerprint` run the TypeScript CLI, so review, approval and
revocation work the same. The rest is missing: there is no dialog, marker, command or notice, ACP does not reopen a
project, and `mcp add` only writes the file, so a trusted project needs a new approval.

The TUI's own approval of project plugins stays separate (`F16-project-plugin-approval.md`).

The server enforces trust for both clients. A project opened in Rust stays restricted until it is approved with
`opencode-native trust`, the TypeScript TUI or the app. Until then each of its shell commands needs an approval that
this client cannot give: the server only takes it through the private local channel, which the native client lacks
(see `jolli-mini-course.md`). The dialog needs the same channel.
