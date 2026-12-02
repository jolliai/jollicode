# CLI branding

The TypeScript CLI prints `Jolli Code` and `jollicode`. The Rust development CLI is still distributed as
`opencode-native` and retains the upstream names in its help and usage text. The help, usage error, and command
metadata generators normalize those two display names before comparing fixtures. They still record the command
structure, flags, diagnostics, and exit codes from the running TypeScript CLI.
