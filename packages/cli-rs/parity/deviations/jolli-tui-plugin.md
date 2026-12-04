# Jolli TUI plugin: `/course`, `/assistant`, `/logout`

TypeScript: the builtin `jolli.tui` plugin (`packages/tui/src/feature-plugins/jolli/`) registers `jolli.course`
(`/course`), `jolli.assistant` (`/assistant`) and `jolli.logout` (`/logout`, alias `/signout`). The first two need the
`jolli_session` flag and the last `jolli_login`; both flags are off in releases, and `jolli_session` is opt-in only.
The plugin also owns `/assignments` (see `jolli-course-assignments.md`).

Rust: `opencode-native` runs no TUI plugins (`D01-no-plugins.md`), so it registers none of these commands.

Reason: course selection, the course gate and Jolli sign-out are Jolli Code features built as a TUI plugin on host
extension points that only the TypeScript client has (specs/v2/jolli-tui.md). The TUI parity check
(`complete::slash_names_and_aliases_match_the_typescript_sources`) leaves these commands out until the Rust client
gains them.
