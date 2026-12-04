# Jolli course assignments: `/assignments`

TypeScript: the builtin `jolli.tui` plugin registers `jolli.assignments` (`/assignments`, "Course assignments") when
the client holds the local interactive transport and the `jolli_session` flag is on. It opens the course task picker
through the signed `jolli.course-task` RPC.

Rust: `opencode-native` has neither the local interactive transport nor the course task picker, so it registers no
such command.

Reason: course task RPCs are refused unless they arrive over the verified local interaction channel, which only the
TypeScript clients implement. `jolli_session` is opt-in only and off in every build. The TUI parity checks
(`app::tests::the_first_layer_follows_app_tsx` and `complete::slash_names_and_aliases_match_the_typescript_sources`)
leave this command out until the Rust client gains the channel.
