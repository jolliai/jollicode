# Jolli Code

Install the CLI with `npm install -g @jolli.ai/jollicode`. Run `jollicode --version` and `jollicode --help` to verify the installation. The installer selects the matching platform package. If install scripts are disabled, enable the package's postinstall step in your package manager.

## Course sessions

Run `jollicode auth login`, then open `jollicode mini --course CS101` in a terminal. Replace CS101 with your course code. Add `--assistant "Tutor"` to select an assistant. Type your message in the interactive prompt. Resume the latest session with `jollicode mini --continue`.

When migrating from v1, replace `jollicode run --course CS101 "Explain recursion"` with the interactive command above. Course input requires an interactive student session. Scripts and pipes cannot supply the student's message or confirm a submission. The full terminal UI also supports `/course` and `/assignments`.

Run `jollicode licenses` for the bundled third-party notices. The platform package includes LICENSE, NOTICE and THIRD-PARTY-LICENSES beside the executable.
