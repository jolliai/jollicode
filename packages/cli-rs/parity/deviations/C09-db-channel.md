# C09: the database name in `debug paths`

TypeScript: `databasePath` names the file after the channel embedded at build time (`version.ts`):
`jollicode.db` for `latest`, `dev`, `beta`, `next`, and `prod`, else `jollicode-<channel>.db`. A build run from
source has channel `local`, so it prints `jollicode-local.db`.

Rust: the same filename rule, including `JOLLICODE_DB` and the `JOLLICODE_DISABLE_CHANNEL_DB` setting with
its legacy alias. The channel is read at run time from `OPENCODE_CHANNEL`, defaulting to `latest`.
Without the variable it prints `jollicode.db`, the
database of a released client.

Reason: the Rust client has no build channel, and `latest` is the channel whose service and
database it uses by default. The P-CLI scenario `C.1/debug-paths` sets `JOLLICODE_DISABLE_CHANNEL_DB=1` so both
sides print `jollicode.db`.
