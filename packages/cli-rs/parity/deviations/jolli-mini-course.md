# Course entry in mini

TypeScript mini opens course sessions when both `jolli_login` and `jolli_session` are enabled and the local
interactive channel is available. It supports `--course` and `--assistant`, the course picker and course-aware
session selection.

Rust `opencode-native mini` accepts the same options for CLI parsing and help, but rejects either option before
connecting to the server. It has no course picker and uses the ordinary session selector.

The native client lacks the private local channel that verifies student input. Until it supports that channel,
use TypeScript mini or the desktop app for course sessions.
